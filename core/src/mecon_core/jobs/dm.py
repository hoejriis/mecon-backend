"""The device-management operations that make and manage jobs (contracts/device-management/v1), served over the job
store. Internal to the jobs module; ``api`` exposes ``DeviceJobs`` and ``dm_http`` its routes.

``previewOperation`` and ``applyPreview`` make a job, ``getJob`` and ``listJobs`` read the caller's own jobs and
``cancelJob`` cancels one. Each runs in one write transaction of the core file, so a change, its job and its audit
entry commit together or not at all. The caller's right is the resolver's (``device.change``: a Fleet Owner of the
device's fleet, decided on the device before the operation runs) and, for an apply, decided again on the preview's
device as it is now; the job is then the caller's in the store, so its ``Authority`` port asks the same question again
before every delivery (``dm-authority-recheck``).

**What is carried.** ``device.reboot``: it is in the dispatch catalogue, signed by this Backend and delivered by
the broker worker. And the changes that make no job: a Fleet Owner's removal, revocation and report of loss of
a device (``NO_JOB``, below), its move to another fleet (``MOVE``, below), an offer of it to an account of the fleet or to an email address, and
the withdrawal of one (``OFFER`` and ``WITHDRAW``, below). Every other operation of the contract's allowlist (an update, an assignment, a change of
settings) is refused ``not_enabled`` once the caller's right and the device's lifecycle are decided:
the core never accepts work it cannot carry. The three reads (health, diagnostics and logs) need dispatch ops the
catalogue does not hold yet (device-management contract, "needs from other contracts"), so no read route is served.

**A removal, a revocation and a report of loss** (``device.remove``, ``device.revoke``, ``device.report_lost``) are
in force at the apply, in the apply's one write transaction, and answer ``job: null``. The device's credentials end
together: its open jobs that nothing was sent for end ``refused`` (``nothing_ran``, one ``job_refused`` entry each; a
job already sent ends ``unknown`` at its abandon deadline, and nothing is delivered any more), every device token
bound to it ends (``device_retired`` for a removal, ``enrolment_revoked`` otherwise), its assignment ends (the
assignee's authorization with it), its broker login is marked for removal (the app deletes it from the
broker as soon as the change has committed, outside the transaction), its lifecycle becomes ``revoked`` or ``lost``, and a removal takes it out of its fleet and out of
every answer. One audit entry names the actor, the fleet, the device, the assignee and the preview. An audit that
cannot be written refuses the whole change (``unavailable``). After a revocation only a removal and a report of loss
are previewed; after a report of loss, only a removal; anything else is ``device_revoked``. A replay of one of the
three is answered with the first answer before the device is looked at, since the change ended what the later checks
look at (``dm-order``). This core holds no contest of a device id yet, so the cascade ends none. The custody of the
device's identity key ends in the same transaction, naming the change (``ic-follows-assignment``,
contracts/identity-custody/v1), and the device's pending offer is withdrawn in it (``dm-offer-one-pending``).

**An offer** (``device.offer``, contracts/device-management/v1 ``dm-offer``) is refused where an assignment would be, at the
preview and again at the apply (``devices.offers.check``). The preview names the expiry it would have and the pending
offer it would withdraw; a pending offer made since makes it ``stale_preview``. The apply makes the offer, withdraws the
older one and writes an entry for each, in one transaction. It answers ``job: null`` and the offer, and leaves the
device's revision and its credentials as they are. **A withdrawal** (``device.offer_withdraw``, ``dm-offer-withdraw``) is
any Fleet Owner's, whoever made the offer. An offer that is not the device's is ``not_found``, and one no longer pending is
``offer_expired``, ``offer_answered`` or ``offer_withdrawn``, at the preview and again at the apply.

**An offer to an address** (``address`` in place of ``account_id``, ``dm-offer-address``) needs no account. The address is
normalised as the identity module does it and never looked up for the caller: the preview, the apply, the offers and the
device's audit are the same whether or not it has an account. The apply asks the identity module (``invite``, the route's)
for the invitation of an address with no account in the same transaction, and the route mails it once that has committed, so
a mail that fails changes no answer. A core that cannot mail refuses every address alike (``not_enabled``), and so does a
cap on such offers (``unavailable``), which counts every address.

**A move** (``device.move`` with ``fleet_id``, ``dm-move``) is a Fleet Owner's who owns the destination too. The destination is
looked up as any fleet is: ``not_found`` for one the caller has no relation to, ``forbidden`` for one they do not own. A
device with any job that has not ended is ``device_busy``. An assignee who may hold a device of the destination keeps this
one. One who may not would lose it by an unassignment, whose identity job this core does not make yet (Issue #500 and
Issue #501), so that move is refused ``not_enabled`` and changes nothing; an owner unassigns the device first. The apply asks
all of it again: an assignee the preview kept who has left the destination is ``user_not_in_fleet``. The device keeps its
credentials and its ended jobs, and its pending offer is withdrawn. No token is revoked: one whose minter does not hold the
device in the destination, or that names the fleet it left, no longer passes the tokens' live check.

**A preview** writes only itself: no job, no audit entry. It names the device's revision, an expiry (300 s) and a
confirmation token (128 bits from a CSPRNG, kept with the preview and compared in constant time). **An apply**
checks, in the contract's order (``dm-order``): the key, that the preview is the caller's, the caller's right and the
device's lifecycle and capability as they are now, a replay of the same key (the first answer, 200; another preview
under the key is ``idempotency_conflict``), that the preview is unused, unexpired and not stale (the device's revision
is the one the preview named), the confirmation, then makes the job (a lifetime of 7 days) and the audit entry, and
raises the device's revision. A reboot is refused ``device_busy`` while another change of the device has not ended.

**Job numbers.** A job of the store is ``job-<n>`` with ``n`` the store's number plus ``JOB_BASE``, so it never meets
the number of an enrolment's job (``job-<n>`` of the enrolment's own sequence): both answer ``getJob``, ``listJobs``
and ``cancelJob`` by their id. An enrolment's job is served by the ``Enrolments`` given to the routes.

**The reboot's view.** A reboot job shows its phase: ``requested`` while it waits or is sent, ``rebooting`` once the
device acknowledged it, ``confirmed`` once the device is seen to have started again, the one way the job succeeds
(``returns``: a signed hello with a higher boot counter), and ``not_confirmed`` when it ended any other way.
"""
from __future__ import annotations

import hmac
import json
import logging
import re
import secrets
import sqlite3
from collections.abc import Callable
from dataclasses import dataclass, field

from .. import access
from ..custody import api as custody_api
from ..devices import api as devices_api
from ..identity import api as identity_api
from ..tokens import api as tokens_api
from . import dm_args, returns, scrub
from .catalogue import OPS
from .device_ports import DeviceAuthority
from .ports import Clock, wall_clock
from .store import JobStore, Settings

# (connection, address, the account that offers, now): the invitation of an address with no account, in the transaction.
Invite = Callable[[sqlite3.Connection, str, str, int], None]

LOG = logging.getLogger("mecon_core.jobs.dm")
PREVIEW_TTL_S = 300
JOB_TTL_S = 604800
JOB_BASE = 1_000_000_000
# Every operation a preview may name (the contract's PreviewRequest), and the one this core carries.
PREVIEW_OPERATIONS = ("firmware.update", "device.assign", "device.unassign", "config.apply", "region.set",
                      "power.saving", "device.reboot", "device.offer", "device.offer_withdraw", "device.move",
                      "device.remove", "device.revoke", "device.report_lost")
CARRIED = ("device.reboot",)
# The changes that make no job: in force at the apply, with the answer ``job: null``. The change each is in the devices
# module's ``end_credentials``.
NO_JOB = {"device.remove": "remove", "device.revoke": "revoke", "device.report_lost": "lost"}
# The other changes that make no job: they end nothing of the device, so they are never in ``NO_JOB``.
OFFER = "device.offer"
WITHDRAW = "device.offer_withdraw"
MOVE = "device.move"
SERVED = (*CARRIED, *NO_JOB, OFFER, WITHDRAW, MOVE)
# How the custody of the device's identity key ends with each change (contracts/identity-custody/v1, ``ended_by``).
CUSTODY_END = {"remove": "remove", "revoke": "revoke", "lost": "report_lost"}
# Why a device token ends: a removal retires the device, a revocation or a report of loss revokes its enrolment.
TOKEN_END = {"remove": "device_retired", "revoke": "enrolment_revoked", "lost": "enrolment_revoked"}
# A change that has not ended keeps another from being previewed on the same device (``device_busy``).
BUSY_OPERATIONS = ("device.reboot", "config.apply", "region.set", "power.saving")
# What a device must be and advertise for an operation (``dm-unsupported``): the roles it applies to and the capability
# the device lists. An operation the device cannot take is ``unsupported`` whatever this Backend carries.
AVAILABILITY = {
    "firmware.update": (("companion", "repeater"), None), "device.reboot": (("companion", "repeater"), "reboot"),
    "config.apply": (("companion", "repeater"), "config.apply"), "region.set": (("repeater",), "region.set"),
    "power.saving": (("repeater",), "power.saving"),
    "device.assign": (("companion",), None), "device.unassign": (("companion",), None),
    "device.offer": (("companion",), None), "device.offer_withdraw": (("companion",), None),
    "device.move": (None, None), "device.remove": (None, None), "device.revoke": (None, None),
    "device.report_lost": (None, None),
}
# The lifecycle operations that stay possible on a device whose credentials are revoked.
STILL_ALLOWED_WHEN_REVOKED = ("device.remove", "device.report_lost")  # a lost device is only removed (``_ended``)

STATUS = {
    "bad_request": 400, "unauthenticated": 401, "forbidden": 403, "not_found": 404, "preview_not_found": 404,
    "device_busy": 409, "not_cancellable": 409, "device_revoked": 409, "stale_preview": 409, "preview_expired": 409,
    "preview_consumed": 409, "device_assigned": 409, "assignment_limit": 409, "user_not_in_fleet": 422,
    "offer_expired": 409, "offer_answered": 409, "offer_withdrawn": 409,
    "confirmation_invalid": 409, "idempotency_conflict": 409, "invalid_value": 422,
    "confirmation_required": 428, "unsupported": 501, "not_enabled": 501, "unavailable": 503,
}
_PREVIEW_ID = re.compile(r"prv-([1-9][0-9]{0,17})")
_ID = re.compile(r"(?!\.{1,2}\Z)[A-Za-z0-9._-]{1,64}")  # the contract's ``Id``
_JOB_ID = re.compile(r"job-([1-9][0-9]{0,17})")
_OPEN = ("accepted", "dispatched", "running")
_PHASE = {"accepted": "requested", "dispatched": "requested", "running": "rebooting", "succeeded": "confirmed"}


class Refused(Exception):
    """An operation the contract refuses. Nothing is written: the transaction rolls back."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


def error(code: str) -> tuple[int, dict]:
    """The core's answer to a refusal: ``{code, retryable}``; the facade adds the rest of the Reader API's body."""
    return STATUS[code], {"code": code, "retryable": code == "unavailable"}


def canon(v: object) -> str:
    return json.dumps(v, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


class _NoSigner:
    """The store these operations use never delivers: the broker worker's store does."""

    def sign(self, device: str, request_id: str, job_number: int | None, command: dict) -> str:
        raise RuntimeError("the device-management operations do not sign")


def job_id(seq: int) -> str:
    return f"job-{JOB_BASE + seq}"


def store_seq(dm_id: object) -> int | None:
    """The store's number of a ``job-<n>`` id this peer made, or None for any other id (an enrolment's, or malformed)."""
    m = _JOB_ID.fullmatch(dm_id) if isinstance(dm_id, str) else None
    return int(m.group(1)) - JOB_BASE if m is not None and int(m.group(1)) > JOB_BASE else None


def _shown(job: dict) -> dict:
    """An enrolment's job with the arguments the table lets a read show; an answer that is no job stays as it is."""
    return {**job, "args": dm_args.public_args(job["operation"], job["args"])} if "args" in job else job


@dataclass
class DeviceJobs:
    """The device-management job operations of one peer. ``peer_id`` names the peer that owns these jobs;
    ``enrolments``, when given, makes an enrolment's job readable, listed and cancellable beside them; ``clock``
    defaults to the identity module's (set by the routes). With ``read_only`` it reads what is stored and opens no job
    store: opening one is a boot, which ends the leases of the broker worker's, and that worker's store expires jobs."""
    peer_id: str
    enrolments: object | None = None
    clock: Clock | None = None
    read_only: bool = False
    mails: bool = False  # the core can mail an invitation (set by the routes): without it no address is offered a device
    _store: JobStore | None = field(default=None, init=False, repr=False)

    # ---- the store on the writer's connection ---------------------------------------------------------------------

    def now(self) -> int:
        return int((self.clock or wall_clock)())

    def store(self, c: sqlite3.Connection) -> JobStore:
        """The job store on this connection, opened once (opening is a boot). It creates, cancels and sweeps; the
        broker worker's store delivers."""
        if self._store is None or self._store.conn is not c:
            clock = self.clock or wall_clock
            self._store = JobStore(c, clock=clock, authority=DeviceAuthority(c, clock), signer=_NoSigner(),
                                   settings=Settings(ttl_max_s=JOB_TTL_S, redeliver_unanswered=False))
        return self._store

    @staticmethod
    def _audit(c: sqlite3.Connection, now: int, actor: str, action: str, **ids) -> int:
        """An audit entry, ids only. An audit that cannot be written refuses the whole change (``unavailable``)."""
        try:
            return devices_api.record_audit(c, now, actor, action, **ids)
        except sqlite3.DatabaseError:
            raise Refused("unavailable") from None

    def sweep(self, c: sqlite3.Connection, now: int) -> None:
        """The store's expiry and abandon deadline, then the audit of each end the store made on its own (an expiry,
        a refusal on authority), once. Run in a savepoint: when the audit cannot be written the operation goes on
        without it, and it is tried again."""
        if self.read_only:
            return
        self.store(c).tick()
        scrub.scrub_previews(c, now)  # a preview that expired unused, or was consumed, keeps no write-only value
        c.execute("SAVEPOINT dm_sweep")
        try:
            rows = c.execute(
                "SELECT d.job_seq, j.device, d.fleet_id, j.state, j.outcome_reason FROM jobs_dm_jobs d "
                "JOIN jobs_jobs j ON j.seq = d.job_seq WHERE d.audited = 0 AND j.state IN ('expired', 'refused') "
                "ORDER BY d.job_seq").fetchall()
            for seq, device, fleet, state, reason in rows:
                if state == "expired" or reason == "authority":
                    devices_api.record_audit(c, now, self.peer_id, "job_expired" if state == "expired"
                                             else "job_refused", fleet_id=fleet, device_id=device, job_id=job_id(seq))
                c.execute("UPDATE jobs_dm_jobs SET audited = 1 WHERE job_seq = ?", (seq,))
            c.execute("RELEASE dm_sweep")
        except sqlite3.DatabaseError:
            c.execute("ROLLBACK TO dm_sweep")
            c.execute("RELEASE dm_sweep")

    # ---- what a device is now, as these operations ask --------------------------------------------------------------

    @staticmethod
    def _facts(c: sqlite3.Connection, device_id: str, now: int) -> dict:
        facts = devices_api.device_facts(c, device_id, now)
        if facts is None:
            raise Refused("not_found")
        return facts

    @staticmethod
    def _available(c: sqlite3.Connection, operation: str, device_id: str, facts: dict) -> None:
        """The device can take the operation: its role is one the operation applies to and it advertised what it needs
        (``unsupported`` otherwise, with no job made and nothing sent). For a reboot the catalogue's own role list
        is read as well."""
        roles, capability = AVAILABILITY[operation]
        if roles is not None and facts["role"] not in roles:
            raise Refused("unsupported")
        if operation in CARRIED and facts["role"] not in OPS[operation]["roles"]:
            raise Refused("unsupported")
        if capability is not None and capability not in devices_api.device_capabilities(c, device_id):
            raise Refused("unsupported")

    @staticmethod
    def _busy(c: sqlite3.Connection, device_id: str) -> bool:
        marks = ", ".join("?" * len(BUSY_OPERATIONS))
        return c.execute(f"SELECT 1 FROM jobs_dm_jobs d JOIN jobs_jobs j ON j.seq = d.job_seq WHERE j.device = ? AND "
                         f"j.state IN ('accepted', 'dispatched', 'running') AND d.operation IN ({marks}) LIMIT 1",
                         (device_id, *BUSY_OPERATIONS)).fetchone() is not None

    @staticmethod
    def _ended(op: str, facts: dict) -> None:
        """A device whose credentials ended takes no change but a removal and a report of loss, and a lost device
        is not reported lost again (``device_revoked``)."""
        if facts["lifecycle"] != "active" and op not in STILL_ALLOWED_WHEN_REVOKED:
            raise Refused("device_revoked")
        if op == "device.report_lost" and facts["lifecycle"] == "lost":
            raise Refused("device_revoked")

    @staticmethod
    def _use(c: sqlite3.Connection, seq: int) -> None:
        """A preview is used once: its apply marks it."""
        c.execute("UPDATE jobs_dm_previews SET consumed = 1 WHERE seq = ?", (seq,))

    @staticmethod
    def _replay(seen: tuple, seq: int) -> tuple[int, dict]:
        """The first answer of a key, for the same preview; another preview under the key is a conflict."""
        if seen[0] != seq:
            raise Refused("idempotency_conflict")
        return 200, json.loads(seen[1])

    # ---- previewOperation -----------------------------------------------------------------------------------------

    def preview(self, c: sqlite3.Connection, ref: access.CallerRef, actor: str, device_id: str,
                body: object) -> tuple[int, dict]:
        """``previewOperation``. The resolver has decided that ``actor`` is a Fleet Owner of the device's fleet."""
        now = self.now()
        self.sweep(c, now)
        op = body.get("operation") if isinstance(body, dict) else None
        if op not in PREVIEW_OPERATIONS:
            raise Refused("invalid_value")
        facts = self._facts(c, device_id, now)
        self._ended(op, facts)
        self._available(c, op, device_id, facts)
        args = {k: v for k, v in body.items() if k != "operation"}
        if not dm_args.check(op, args):
            raise Refused("invalid_value")
        if op not in SERVED:
            raise Refused("not_enabled")
        if op == OFFER:
            args, change = self._offer_change(c, device_id, body, now)
        elif op == WITHDRAW:
            args, change = self._withdrawal(c, device_id, body, now)
        elif op == MOVE:
            args, change = self._move_change(c, ref, device_id, body, facts["fleet"], now)
        elif op in NO_JOB:  # nothing else open keeps a device's credentials from ending
            change = self._lifecycle_change(NO_JOB[op], facts)
        else:
            if self._busy(c, device_id):
                raise Refused("device_busy")
            change = {"consequence": "offline_until_return"}
        rev = devices_api.device_revision(c, device_id)
        token = "ct_" + secrets.token_hex(16)
        expires = now + PREVIEW_TTL_S
        seq = c.execute("INSERT INTO jobs_dm_previews (actor, device_id, operation, args, rev, change, created_at, "
                        "expires_at, token) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                        (actor, device_id, op, canon(args), rev, canon(change), now, expires, token)).lastrowid
        return 200, {"preview_id": f"prv-{seq}", "device_id": device_id, "operation": op, "device_rev": rev,
                     "expires_at": expires, "requires_confirmation": True, "confirm_token": token, "change": change}

    @staticmethod
    def _lifecycle_change(change: str, facts: dict) -> dict:
        """What a removal, a revocation or a report of loss does, as a preview names it: the states of the
        credentials before and after, the assignee whose authorization ends, and for a removal the fleet it leaves."""
        out = {"lifecycle_before": facts["lifecycle"], "lifecycle_after": devices_api.lifecycle_after(change, facts["lifecycle"]),
               "assigned_user_before": facts["assigned"], "assigned_user_after": None,
               "authorization_revoked_for": [] if facts["assigned"] is None else [facts["assigned"]]}
        if change == "remove":
            out.update({"fleet_before": facts["fleet"], "fleet_after": None})
        return out

    @staticmethod
    def _may_offer(c: sqlite3.Connection, device_id: str, account_id: str | None) -> None:
        try:
            devices_api.check_offer(c, device_id, account_id)
        except devices_api.DevicesRefused as e:
            raise Refused(e.code) from None

    def _offer_change(self, c: sqlite3.Connection, device_id: str, body: dict, now: int) -> tuple[dict, dict]:
        """The arguments of an offer and what it does, as its preview names it. An offer names exactly one of an account
        and an address."""
        if not set(body) <= {"operation", "account_id", "address", "expires_in_s"} \
                or ("account_id" in body) == ("address" in body):
            raise Refused("invalid_value")
        ttl = body.get("expires_in_s", devices_api.OFFER_TTL_DEFAULT_S)
        if type(ttl) is not int or not devices_api.OFFER_TTL_MIN_S <= ttl <= devices_api.OFFER_TTL_MAX_S:
            raise Refused("invalid_value")
        if "address" in body:
            to = {"address": self._address(body["address"])}
            if not self.mails:
                raise Refused("not_enabled")
        else:
            to = {"account_id": body["account_id"]}
            if not isinstance(to["account_id"], str) or _ID.fullmatch(to["account_id"]) is None:
                raise Refused("invalid_value")
        self._may_offer(c, device_id, to.get("account_id"))
        return {**to, "expires_in_s": ttl}, {
            **{f"offer_{k}": v for k, v in to.items()}, "offer_expires_at": now + ttl,
            "withdraws_offer_id": devices_api.pending_offer(c, device_id, now)}

    @staticmethod
    def _address(v: object) -> str:
        """An email address as the identity module keeps it, or ``invalid_value``."""
        try:
            if not isinstance(v, str):
                raise Refused("invalid_value")
            v.encode("utf-8")  # a lone surrogate is no text the core can keep
            return identity_api.normalize_address(v)
        except (UnicodeEncodeError, identity_api.IdentityRefused):
            raise Refused("invalid_value") from None

    @staticmethod
    def _open_offer(c: sqlite3.Connection, device_id: str, offer_id: str, now: int) -> str | None:
        """The account offered the device by its pending offer ``offer_id``, or None for one made to an address."""
        try:
            return devices_api.open_offer(c, device_id, offer_id, now)[1]
        except devices_api.DevicesRefused as e:
            raise Refused(e.code) from None

    def _withdrawal(self, c: sqlite3.Connection, device_id: str, body: dict, now: int) -> tuple[dict, dict]:
        """The arguments of a withdrawal and what it does, as its preview names it."""
        offer_id = body.get("offer_id")
        if set(body) != {"operation", "offer_id"} or not isinstance(offer_id, str) or _ID.fullmatch(offer_id) is None:
            raise Refused("invalid_value")
        account = self._open_offer(c, device_id, offer_id, now)
        return {"offer_id": offer_id}, {"offer_id": offer_id, **({} if account is None else {"offer_account_id": account})}

    @staticmethod
    def _nothing_open(c: sqlite3.Connection, device_id: str) -> None:
        """No job of the device waits or runs, whatever it is: none of the fleet it leaves is answered after it left."""
        if c.execute("SELECT 1 FROM jobs_jobs WHERE device = ? AND state IN ('accepted', 'dispatched', 'running') LIMIT 1",
                     (device_id,)).fetchone() is not None:
            raise Refused("device_busy")

    def _move_change(self, c: sqlite3.Connection, ref: access.CallerRef, device_id: str, body: dict, fleet: str,
                     now: int) -> tuple[dict, dict]:
        """The arguments of a move and what it does, as its preview names it."""
        to = body.get("fleet_id")
        if set(body) != {"operation", "fleet_id"} or not isinstance(to, str) or _ID.fullmatch(to) is None or to == fleet:
            raise Refused("invalid_value")
        access.authorize(c, ref, "fleet.move_into", to, now=now)
        self._nothing_open(c, device_id)
        assignee = devices_api.live_holder(c, device_id)
        if assignee is not None and not devices_api.may_hold(c, to, assignee):
            raise Refused("not_enabled")  # it would end the assignment: Issue #500 and Issue #501
        return {"fleet_id": to}, {"fleet_before": fleet, "fleet_after": to, "assigned_user_before": assignee,
                                  "assigned_user_after": assignee, "authorization_revoked_for": []}

    @staticmethod
    def ended_device(c: sqlite3.Connection, preview_id: str) -> str | None:
        """The device whose credentials the applied preview ended, or None when it ended none."""
        device_id, op = c.execute("SELECT device_id, operation FROM jobs_dm_previews WHERE seq = ?",
                                  (int(preview_id.removeprefix("prv-")),)).fetchone()
        return device_id if op in NO_JOB else None

    # ---- applyPreview ---------------------------------------------------------------------------------------------

    def apply(self, c: sqlite3.Connection, ref: access.CallerRef, actor: str, preview_id: str, idem: str,
              token: object, invite: Invite | None = None) -> tuple[int, dict]:
        """``applyPreview``: the contract's order (``dm-order``), then the job, its audit entry and the new revision.
        ``invite`` makes the invitation an offer to an address may need."""
        now = self.now()
        self.sweep(c, now)
        m = _PREVIEW_ID.fullmatch(preview_id) if isinstance(preview_id, str) else None
        row = None if m is None else c.execute(
            "SELECT seq, actor, device_id, operation, args, rev, change, expires_at, token, consumed "
            "FROM jobs_dm_previews WHERE seq = ?", (int(m.group(1)),)).fetchone()
        if row is None or row[1] != actor:
            raise Refused("preview_not_found")
        seq, _, device_id, op, args, rev, change, expires_at, expected, consumed = row
        seen = c.execute("SELECT preview_seq, body FROM jobs_dm_applies WHERE actor = ? AND idem_key = ?",
                         (actor, idem)).fetchone()
        # A removal, a revocation and a report of loss end what the checks below look at (the right on the device,
        # its lifecycle): their replay, and any key used again for a preview of a device no longer in a fleet, is
        # answered at once (``dm-order``).
        if seen is not None and (op in NO_JOB or devices_api.device_record(c, device_id) is None):
            return self._replay(seen, seq)
        # the caller's right on the device as it is now, then its lifecycle and capability
        access.authorize(c, ref, "device.change", device_id, now=now)
        facts = self._facts(c, device_id, now)
        self._ended(op, facts)
        self._available(c, op, device_id, facts)
        if op not in SERVED:
            raise Refused("not_enabled")
        if seen is not None:
            return self._replay(seen, seq)
        if consumed:
            raise Refused("preview_consumed")
        if now >= expires_at:
            raise Refused("preview_expired")
        if devices_api.device_revision(c, device_id) != rev:
            raise Refused("stale_preview")
        if op == OFFER:  # the account and the offers are not the device's: its revision does not show a change of them
            self._may_offer(c, device_id, json.loads(args).get("account_id"))
            if devices_api.pending_offer(c, device_id, now) not in (None, json.loads(change)["withdraws_offer_id"]):
                raise Refused("stale_preview")
        if op == WITHDRAW:
            self._open_offer(c, device_id, json.loads(args)["offer_id"], now)
        if op == MOVE:  # neither the destination, the assignee's place in it nor a job is in the device's revision
            to, kept = json.loads(args)["fleet_id"], json.loads(change)["assigned_user_after"]
            access.authorize(c, ref, "fleet.move_into", to, now=now)
            if kept is not None and not devices_api.may_hold(c, to, kept):
                raise Refused("user_not_in_fleet")
            self._nothing_open(c, device_id)
        if token is None:
            raise Refused("confirmation_required")
        if not isinstance(token, str) or not hmac.compare_digest(token.encode("utf-8"), expected.encode("utf-8")):
            raise Refused("confirmation_invalid")
        if op in NO_JOB:
            return self._end_credentials(c, actor, seq, idem, NO_JOB[op], device_id, now)
        if op in (OFFER, WITHDRAW):
            return self._offer(c, actor, seq, idem, op, json.loads(args), device_id, facts["fleet"], now, invite)
        if op == MOVE:
            return self._move(c, actor, seq, idem, json.loads(args)["fleet_id"], device_id, now)
        answer = self.store(c).create(actor, {"device": device_id, "command": {"op": op, "args": json.loads(args)},
                                              "ttl_s": JOB_TTL_S}, f"dm-prv-{seq}")
        out = answer.response
        if out.get("outcome") != "created":
            code = out.get("error", {}).get("code")
            raise Refused({"not_found": "not_found", "conflict": "idempotency_conflict"}.get(code, "unsupported"))
        job_seq = int(out["job_id"].split("_")[1])
        LOG.info("%s of %s made as %s with %s", op, device_id, job_id(job_seq), dm_args.public_args(op, json.loads(args)))
        c.execute("INSERT INTO jobs_dm_jobs (job_seq, operation, fleet_id, preview_seq, args) VALUES (?, ?, ?, ?, ?)",
                  (job_seq, op, facts["fleet"], seq, args))
        if op == "device.reboot":
            returns.expect(c, job_seq)
        self._use(c, seq)
        scrub.scrub_preview_args(c, seq)  # the job holds its own copy, until it closes
        audit_seq = self._audit(c, now, actor, "reboot_requested", fleet_id=facts["fleet"], device_id=device_id,
                                job_id=job_id(job_seq))
        new_rev = devices_api.bump_revision(c, device_id, now)
        body = {"preview_id": f"prv-{seq}", "device_rev": new_rev, "audit_id": f"aud-{audit_seq}",
                "job": self.view(c, job_seq)}
        c.execute("INSERT INTO jobs_dm_applies (actor, idem_key, preview_seq, body, created_at) VALUES (?, ?, ?, ?, ?)",
                  (actor, idem, seq, canon(body), now))
        return 202, json.loads(canon(body))  # the bytes a replay of the key answers

    def _applied(self, c: sqlite3.Connection, actor: str, seq: int, idem: str, done: dict, now: int) -> dict:
        """The preview of a change that makes no job is used and its answer is kept under the key; the answer."""
        self._use(c, seq)
        body = {"preview_id": f"prv-{seq}", "device_rev": done["revision"], "audit_id": f"aud-{done['audit_seq']}",
                "job": None}
        c.execute("INSERT INTO jobs_dm_applies (actor, idem_key, preview_seq, body, created_at) VALUES (?, ?, ?, ?, ?)",
                  (actor, idem, seq, canon(body), now))
        return body

    def _end_credentials(self, c: sqlite3.Connection, actor: str, seq: int, idem: str, change: str, device_id: str,
                         now: int) -> tuple[int, dict]:
        """The apply of a removal, a revocation or a report of loss, in the apply's transaction: the device's open
        jobs, tokens and identity key custody end, then the device's own change (its assignment, lifecycle, login, pending
        offer and the entries), then the
        preview is used and the answer is kept under the key. A database that refuses any of it (the audit
        included) refuses the whole change: nothing is kept."""
        try:
            for dm_id in self.store(c).end_waiting(device_id).response["jobs"]:
                job_seq = int(dm_id.split("_")[1])
                row = c.execute("SELECT fleet_id FROM jobs_dm_jobs WHERE job_seq = ?", (job_seq,)).fetchone()
                if row is not None:  # the refusal's own entry; the sweep has nothing left to write for it
                    self._audit(c, now, actor, "job_refused", fleet_id=row[0], device_id=device_id,
                                job_id=job_id(job_seq))
                    c.execute("UPDATE jobs_dm_jobs SET audited = 1 WHERE job_seq = ?", (job_seq,))
            tokens_api.end_for_device(c, device_id, TOKEN_END[change], actor, now)
            # Before the device's change, which ends the assignment: custody ends here naming this change.
            custody_api.end_for_device(c, device_id, CUSTODY_END[change], actor, now)
            done = devices_api.end_credentials(c, device_id, change, now, actor, f"prv-{seq}")
            body = self._applied(c, actor, seq, idem, done, now)
        except devices_api.DevicesRefused as e:
            raise Refused(e.code if e.code in STATUS else "unavailable") from None
        except sqlite3.DatabaseError:
            raise Refused("unavailable") from None
        return 202, json.loads(canon(body))  # the bytes a replay of the key answers

    def _offer(self, c: sqlite3.Connection, actor: str, seq: int, idem: str, op: str, args: dict, device_id: str,
               fleet: str, now: int, invite: Invite | None) -> tuple[int, dict]:
        """The apply of an offer (with the withdrawal of the older one) or of a withdrawal: the offer and the entries, for an
        address the invitation it may need, then the preview is used and the answer is kept under the key. A database that
        refuses any of it keeps nothing."""
        address = args.get("address")
        if address is not None and (invite is None or not self.mails):
            raise Refused("not_enabled")  # the core stopped mailing after the preview
        try:
            if op == OFFER:
                if address is not None:
                    invite(c, address, actor, now)
                offer, audit_seq = devices_api.make_offer(c, device_id, fleet, args.get("account_id"),
                                                          args["expires_in_s"], now, actor, f"prv-{seq}", address)
            else:
                offer, audit_seq = devices_api.withdraw_offer(c, device_id, fleet, args["offer_id"], now, actor,
                                                              f"prv-{seq}")
            self._use(c, seq)
            body = {"preview_id": f"prv-{seq}", "device_rev": devices_api.device_revision(c, device_id),
                    "audit_id": f"aud-{audit_seq}", "job": None, "offer": offer}
            c.execute("INSERT INTO jobs_dm_applies (actor, idem_key, preview_seq, body, created_at) "
                      "VALUES (?, ?, ?, ?, ?)", (actor, idem, seq, canon(body), now))
        except sqlite3.DatabaseError:
            raise Refused("unavailable") from None
        return 202, json.loads(canon(body))  # the bytes a replay of the key answers

    def _move(self, c: sqlite3.Connection, actor: str, seq: int, idem: str, fleet: str, device_id: str,
              now: int) -> tuple[int, dict]:
        """The apply of a move: the device's fleet, its pending offer and the entries, then the preview is used and the
        answer is kept under the key. A database that refuses any of it keeps nothing."""
        try:
            done = devices_api.move_device(c, device_id, fleet, now, actor, f"prv-{seq}")
            body = self._applied(c, actor, seq, idem, done, now)
        except devices_api.DevicesRefused as e:
            raise Refused(e.code) from None
        except sqlite3.DatabaseError:
            raise Refused("unavailable") from None
        return 202, json.loads(canon(body))  # the bytes a replay of the key answers

    # ---- the jobs ---------------------------------------------------------------------------------------------------

    def view(self, c: sqlite3.Connection, seq: int) -> dict:
        """The job as its creator reads it (``Job``). The reboot's outcome is the creator's while they are still a
        Fleet Owner of the device's fleet; after that it is withheld and the job says so."""
        (_, caller, device, state, created, updated, expires, cancel_at, reason, status, ended,
         op, fleet, args) = c.execute(
            "SELECT j.seq, j.caller, j.device, j.state, j.created_at, j.updated_at, j.expires_at, "
            "j.cancel_requested_at, j.outcome_reason, j.outcome_status, j.outcome_at, d.operation, d.fleet_id, d.args "
            "FROM jobs_jobs j JOIN jobs_dm_jobs d ON d.job_seq = j.seq WHERE j.seq = ?", (seq,)).fetchone()
        view = {"id": job_id(seq), "operation": op, "device_id": device, "fleet_id": fleet, "state": state,
                "created_at": created, "updated_at": updated, "expires_at": expires, "peer_id": self.peer_id,
                "caller_id": caller,
                "outcome": None if reason is None else {"reason": reason, "device_status": status, "at": ended},
                "cancel_requested_at": cancel_at, "args": dm_args.public_args(op, json.loads(args))}
        facts = devices_api.device_facts(c, device, self.now())
        if facts is not None and caller in facts["owners"]:
            view["reboot"] = {"phase": _PHASE.get(state, "not_confirmed")}
        else:
            view["result_withheld"] = True
        return view

    def _own(self, c: sqlite3.Connection, actor: str, dm_id: object, fleet_scope: str | None = None) -> int | None:
        seq = store_seq(dm_id)
        if seq is None:
            return None
        row = c.execute("SELECT 1 FROM jobs_jobs j JOIN jobs_dm_jobs d ON d.job_seq = j.seq WHERE j.seq = ? AND "
                        "j.caller = ? AND (? IS NULL OR d.fleet_id = ?)",
                        (seq, actor, fleet_scope, fleet_scope)).fetchone()
        return seq if row is not None else None

    def job(self, c: sqlite3.Connection, actor: str, dm_id: str, fleet_scope: str | None = None) -> tuple[int, dict]:
        """``getJob``: a job the caller made, or an enrolment's the caller opened or is named by; with ``fleet_scope``
        (an agent token's fleet), of that fleet only. Any other job, a malformed id and a missing one are
        ``not_found``."""
        now = self.now()
        self.sweep(c, now)
        seq = self._own(c, actor, dm_id, fleet_scope)
        if seq is not None:
            return 200, self.view(c, seq)
        if store_seq(dm_id) is None and self.enrolments is not None:
            found = self.enrolments.job(c, actor, dm_id, now, fleet_scope)
            if found is not None:
                return 200, _shown(found)
        raise Refused("not_found")

    def jobs(self, c: sqlite3.Connection, actor: str, device_id: object = None,
             fleet_scope: str | None = None) -> tuple[int, dict]:
        """``listJobs``: exactly the caller's own jobs (and their enrolments'), for one device when it is named and of
        one fleet with ``fleet_scope``, oldest first."""
        now = self.now()
        self.sweep(c, now)
        out = [(r[1], r[0], self.view(c, r[0])) for r in c.execute(
            "SELECT j.seq, j.created_at FROM jobs_jobs j JOIN jobs_dm_jobs d ON d.job_seq = j.seq WHERE j.caller = ? "
            "AND (? IS NULL OR j.device = ?) AND (? IS NULL OR d.fleet_id = ?) ORDER BY j.seq",
            (actor, device_id, device_id, fleet_scope, fleet_scope))]
        if self.enrolments is not None:
            out += [(v["created_at"], JOB_BASE * 2, _shown(v))
                    for v in self.enrolments.jobs(c, actor, now, device_id, fleet_scope)]
        out.sort(key=lambda t: (t[0], t[1]))
        return 200, {"jobs": [t[2] for t in out]}

    def cancel(self, c: sqlite3.Connection, actor: str, dm_id: str) -> tuple[int, dict]:
        """``cancelJob``: before the job is dispatched it is ``cancelled`` at once (200). Nothing is sent to a device
        whose credentials are revoked, a cancel included (``device_revoked``). A reboot that was sent, a second
        cancel and a job that has ended are ``not_cancellable``: no job this core carries can be called back from the
        device. An enrolment's job is cancelled as ``Enrolments`` decides."""
        now = self.now()
        self.sweep(c, now)
        seq = self._own(c, actor, dm_id)
        if seq is None:
            if store_seq(dm_id) is None and self.enrolments is not None:
                status, answer = self.enrolments.cancel_job(c, actor, dm_id, now)
                return status, _shown(answer)
            raise Refused("not_found")
        device, state, cancel_at, fleet = c.execute(
            "SELECT j.device, j.state, j.cancel_requested_at, d.fleet_id FROM jobs_jobs j "
            "JOIN jobs_dm_jobs d ON d.job_seq = j.seq WHERE j.seq = ?", (seq,)).fetchone()
        facts = devices_api.device_facts(c, device, now)
        if facts is not None and facts["lifecycle"] != "active":
            raise Refused("device_revoked")
        if cancel_at is not None or state != "accepted":
            raise Refused("not_cancellable")
        if self.store(c).cancel(actor, f"job_{seq}").response.get("outcome") != "cancelled":
            raise Refused("not_cancellable")
        self._audit(c, now, actor, "job_cancelled", fleet_id=fleet, device_id=device, job_id=job_id(seq))
        c.execute("UPDATE jobs_dm_jobs SET audited = 1 WHERE job_seq = ?", (seq,))
        return 200, self.view(c, seq)
