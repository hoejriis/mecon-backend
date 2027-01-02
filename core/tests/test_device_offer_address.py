"""An offer of a device to an email address (``device.offer`` with ``address``: ``dm-offer-address`` and
``dm-offer-invitation``), against a real SQLite core with every module at its head and the real resolver.

The one promise under every test: a Fleet Owner learns nothing of whether an address has an account. The contract's cases
``off-22`` and ``off-27`` are replayed in ``test_devices_enrolment_cases.py``. Every account, address and id is made up.
"""
from __future__ import annotations

import json
import logging
import sqlite3

import pytest

from devices_helpers import T0, account, assign, device, tx
from mecon_core import migrations as migr
from mecon_core.devices import offers as offers_mod
from mecon_core.devices import store as dstore
from mecon_core.devices.api import MODULE as DEVICES
from mecon_core.identity import store as istore
from test_device_offers import WEEK, entries, offers, stored, withdrawal
from test_jobs_dm_routes import World, rig, w  # noqa: F401 (rig and w: fixtures)

NEW = "someone.new@example.org"
OLD = "has.account@example.org"  # an active account of no fleet
CAPPED = (503, {"code": "unavailable", "retryable": True})


@pytest.fixture
def known(w):  # noqa: F811
    return account(w.c, "has.account")


def ask(w: World, address: object, who=None, device_id=None, **more):  # noqa: F811
    return w.preview(who or w.owner, device_id or w.d2, "device.offer", address=address, **more)


def made(w: World, address: str, key="k-1", who=None, device_id=None, **more) -> dict:  # noqa: F811
    status, p = ask(w, address, who, device_id, **more)
    assert status == 200, p
    status, a = w.apply(who or w.owner, p, key=key)
    assert status == 202, a
    return a["offer"]


def mails(w: World) -> list:  # noqa: F811
    w.rig.identity.mail.join()
    return w.rig.identity.mail.mailer.sent


def state(w: World, address: str) -> list:  # noqa: F811
    return w.rows("SELECT account_id, state, instance_admin, display_name FROM identity_accounts WHERE address = ?", address)


def masked(v, address: str):
    """An answer without what may differ between two addresses: the ids, the confirmation token and the address."""
    if isinstance(v, list):
        return [masked(x, address) for x in v]
    if isinstance(v, dict):
        return {k: "#" if k == "id" or k.endswith("_id") or k == "confirm_token" else masked(x, address) for k, x in v.items()}
    return "<address>" if v == address else v


# -- the same answers -------------------------------------------------------------------------------------------------------

@pytest.mark.parametrize("kind", ["active", "disabled", "member", "holds five", "invited"])
def test_a_known_and_an_unknown_address_get_the_same_answers_and_the_same_audit(w, kind):  # noqa: F811
    acct = account(w.c, "has.account")
    if kind == "disabled":
        tx(w.c, istore.disable, acct, T0)
    elif kind == "invited":
        w.c.execute("UPDATE identity_accounts SET state = 'invited' WHERE account_id = ?", (acct,))
    elif kind in ("member", "holds five"):
        tx(w.c, dstore.grant_role, w.north, acct, "member", T0)
        for i in range(5 if kind == "holds five" else 0):
            assign(w.c, device(w.c, w.north, label=f"m{i}"), acct)
    other = device(w.c, w.north, label="another")
    w.c.execute("DELETE FROM devices_audit")
    got = {}
    for n, (address, dev) in enumerate(((OLD, w.d2), (NEW, other)), 1):
        status, p = ask(w, address, device_id=dev)
        applied = w.apply(w.owner, p, key=f"k-{n}")
        replay = w.apply(w.owner, p, key=f"k-{n}")
        seen = [(status, p), applied, replay, offers(w, device_id=dev), withdrawal(w, applied[1]["offer"]["id"], device_id=dev)]
        assert [s for s, _ in seen] == [200, 202, 200, 200, 200]
        got[address] = masked(json.loads(json.dumps(seen)), address)
    assert got[OLD] == got[NEW]
    first, second = entries(w)
    assert first[:3] == second[:3] == (w.owner, "offer_made", w.north) and first[4] is None and second[4] is None


def test_the_owner_reads_the_address_and_never_an_account_id(w, known):  # noqa: F811
    status, p = ask(w, "  Has.Account@Example.ORG ")
    assert p["change"] == {"offer_address": OLD, "offer_expires_at": T0 + WEEK, "withdraws_offer_id": None}
    offer = w.apply(w.owner, p)[1]["offer"]
    assert offer == {"id": "aoff-1", "device_id": w.d2, "offered_to": OLD, "offered_by": w.owner, "state": "pending",
                     "created_at": T0, "expires_at": T0 + WEEK}
    assert offers(w) == (200, {"device_id": w.d2, "items": [offer]})
    assert known not in json.dumps([p, offer]) and withdrawal(w)[1]["change"] == {"offer_id": "aoff-1"}


def test_an_offer_to_an_address_is_no_membership(w, known):  # noqa: F811
    made(w, OLD)
    assert w.rows("SELECT 1 FROM devices_fleet_roles WHERE account_id = ?", known) == []
    assert w.preview(w.owner, w.d2, "device.offer", account_id=known)[1]["code"] == "user_not_in_fleet"


# -- the request ------------------------------------------------------------------------------------------------------------

@pytest.mark.parametrize("address", ["", " ", "not-an-address", "two words@example.org", "a@b@c", 5, None, ["a@b"],
                                     "a" * 243 + "@example.org", "\ud800@example.org"])
def test_what_is_not_an_address_is_an_invalid_value(w, address):  # noqa: F811
    body = json.dumps({"caller": w.caller(w.owner), "device_id": w.d2,
                       "request": {"operation": "device.offer", "address": address}})
    r = w.rig.client.post("/device-management/previews/create", content=body,
                          headers={**w.rig.auth(), "content-type": "application/json"})
    assert r.status_code == 422 and r.json()["code"] == "invalid_value" and w.previews() == []


def test_an_address_longer_than_a_name_may_be_is_invited_like_any_other(w):  # noqa: F811
    long = "a" * 242 + "@example.org"
    assert len(long) == 254 and made(w, long)["offered_to"] == long
    assert state(w, long)[0][1:] == ("invited", 0, long[:200])


def test_an_assigned_device_is_not_offered_to_an_address_at_the_preview_or_the_apply(w):  # noqa: F811
    assert ask(w, NEW, device_id=w.d1)[1]["code"] == "device_assigned"
    _, p = ask(w, NEW)
    assign(w.c, w.d2, w.member)
    assert w.apply(w.owner, p)[0] == 409 and stored(w) == [] and state(w, NEW) == [] and mails(w) == []


def test_only_a_fleet_owner_offers_to_an_address(w):  # noqa: F811
    assert [ask(w, NEW, who)[1]["code"] for who in (w.member, w.other_owner)] == ["forbidden", "not_found"]


# -- the invitation ---------------------------------------------------------------------------------------------------------

def test_an_address_with_no_account_is_invited_as_a_user_and_mailed_after_the_apply_only(w, known):  # noqa: F811
    _, p = ask(w, NEW)
    assert state(w, NEW) == [] and mails(w) == []  # a preview invites nobody
    assert w.apply(w.owner, p)[0] == 202
    (acct, st, admin, _), = state(w, NEW)
    assert (st, admin) == ("invited", 0) and [m.to for m in mails(w)] == [NEW]
    assert w.rows("SELECT kind, expires_at FROM identity_login_requests WHERE account_id = ?", acct) == [("invite", T0 + WEEK)]
    assert w.apply(w.owner, p)[0] == 200 and len(mails(w)) == 1  # a replay sends nothing again
    made(w, OLD, "k-2")
    assert len(mails(w)) == 1 and state(w, OLD)[0][1] == "active"


def test_the_mailed_link_makes_the_account_active_and_the_offer_still_names_its_address(w):  # noqa: F811
    offer = made(w, NEW)
    token = mails(w)[0].body.split("#token=")[1].split()[0]
    assert w.rig.approve(token).json()["outcome"] == "activated"
    assert state(w, NEW)[0][1] == "active" and offers(w)[1]["items"] == [offer]


def test_a_disabled_account_is_not_invited_back(w, known):  # noqa: F811
    tx(w.c, istore.disable, known, T0)
    made(w, OLD)
    assert mails(w) == [] and state(w, OLD)[0][1] == "disabled"


def test_an_invited_address_is_invited_again_and_keeps_what_the_operator_gave_it(w):  # noqa: F811
    acct, _, _ = tx(w.c, istore.invite, NEW, "Ada", True, T0, printed=False)
    w.rig.clock.advance(60)
    made(w, NEW)
    now = T0 + 60
    assert state(w, NEW) == [(acct.account_id, "invited", 1, "Ada")] and len(mails(w)) == 1
    assert w.rows("SELECT expires_at FROM identity_login_requests WHERE account_id = ? ORDER BY created_at",
                  acct.account_id) == [(now,), (now + WEEK,)]  # the first link stopped working


def test_an_offer_never_outlives_the_invitation_it_is_made_with():
    assert offers_mod.TTL_MAX_S <= istore.INVITE_LIFETIME_S


def test_no_audit_entry_and_no_log_line_carries_the_address(w, known, caplog, capfd):  # noqa: F811
    caplog.set_level(logging.DEBUG)
    made(w, NEW)
    made(w, OLD, "k-2")
    mails(w)
    kept = json.dumps([w.rows(f"SELECT * FROM {t}") for t in ("devices_audit", "identity_audit")])
    out, err = capfd.readouterr()
    for text in (kept, caplog.text, out, err):
        assert NEW not in text and OLD not in text and "s***@" not in text and "h***@" not in text
    assert w.rows("SELECT actor, action, detail FROM identity_audit WHERE action = 'invite'") == [
        (w.owner, "invite", "offered a device, mailed link")]


# -- what fails -------------------------------------------------------------------------------------------------------------

def test_a_mail_that_fails_or_is_dropped_changes_no_answer(w, known, capfd):  # noqa: F811
    class Down:
        def send(self, mail):
            raise OSError(f"no route for {mail.to}")
    w.rig.identity.mail.mailer = Down()
    a, b = made(w, OLD), made(w, NEW, "k-2")
    w.rig.identity.mail.join()
    assert w.rig.identity.mail.failed == 1 and NEW not in capfd.readouterr().err
    assert masked(a, OLD) == masked(b, NEW) and state(w, NEW)[0][1] == "invited"
    w.rig.identity.mail.put = lambda mail: False  # a full queue
    assert masked(made(w, "third@example.org", "k-3"), "third@example.org") == masked(a, OLD)


def test_an_apply_that_is_refused_invites_and_mails_nobody(w):  # noqa: F811
    _, p = ask(w, NEW)
    w.c.execute("CREATE TRIGGER t BEFORE INSERT ON devices_audit BEGIN SELECT RAISE(ABORT, 'down'); END")
    assert w.apply(w.owner, p) == CAPPED
    assert state(w, NEW) == [] and mails(w) == [] and stored(w) == []
    assert w.rows("SELECT 1 FROM identity_counters WHERE name LIKE 'offer_to_address:%'") == []
    w.c.execute("DROP TRIGGER t")
    assert w.apply(w.owner, p)[0] == 202 and len(mails(w)) == 1


def test_a_core_that_cannot_mail_refuses_every_address_alike(w, known):  # noqa: F811
    _, p = ask(w, NEW)
    w.rig.jobs.mails = False
    assert [ask(w, a) for a in (NEW, OLD)] == [(501, {"code": "not_enabled", "retryable": False})] * 2
    assert w.apply(w.owner, p)[1]["code"] == "not_enabled" and stored(w) == [] and state(w, NEW) == []
    assert ask(w, "nonsense")[1]["code"] == "invalid_value"


def test_a_cap_on_offers_to_addresses_counts_a_known_address_too_and_is_the_owners_own(w, known):  # noqa: F811
    limits = w.rig.identity.limits
    object.__setattr__(limits, "offer_account", (2, 3600))
    try:
        made(w, OLD), made(w, NEW, "k-2")
        for n, address in enumerate((OLD, "third@example.org")):
            _, p = ask(w, address)
            assert w.apply(w.owner, p, key=f"c-{n}") == CAPPED
        assert state(w, "third@example.org") == [] and len(mails(w)) == 1 and len(stored(w)) == 2
        made(w, OLD, "k-4", who=w.owner2)  # another owner's count is another's
        w.rig.clock.advance(3600)
        made(w, "third@example.org", "k-5")
    finally:
        object.__setattr__(limits, "offer_account", type(limits).offer_account)


def test_offers_to_addresses_count_in_the_instances_mail_cap_whatever_the_address(w, known):  # noqa: F811
    made(w, OLD)
    assert w.rows("SELECT count FROM identity_counters WHERE name = 'mail_global'") == [(1,)]
    w.c.execute("UPDATE identity_counters SET count = 200 WHERE name = 'mail_global'")
    for n, address in enumerate((OLD, NEW)):
        _, p = ask(w, address)
        assert w.apply(w.owner, p, key=f"c-{n}") == CAPPED


# -- one pending offer and the schema ---------------------------------------------------------------------------------------

def test_an_offer_to_an_address_withdraws_an_accounts_and_the_other_way_round(w):  # noqa: F811
    w.apply(w.owner, w.preview(w.owner, w.d2, "device.offer", account_id=w.member)[1], key="k-1")
    made(w, NEW, "k-2")
    w.apply(w.owner, w.preview(w.owner, w.d2, "device.offer", account_id=w.member)[1], key="k-3")
    assert stored(w) == [(1, w.member, "withdrawn"), (2, None, "withdrawn"), (3, w.member, "pending")]
    assert [(e[1], e[4], e[6]) for e in entries(w)] == [
        ("offer_made", w.member, "aoff-1"), ("offer_made", None, "aoff-2"), ("offer_withdrawn", w.member, "aoff-1"),
        ("offer_made", w.member, "aoff-3"), ("offer_withdrawn", None, "aoff-2")]


@pytest.mark.parametrize("account_id, address", [(None, None), ("member", NEW), (None, "a@"), (None, "a" * 255)])
def test_the_schema_wants_exactly_one_target(w, account_id, address):  # noqa: F811
    with pytest.raises(sqlite3.IntegrityError, match="CHECK"):
        w.c.execute("INSERT INTO devices_offers (device_id, account_id, address, offered_by, created_at, expires_at) "
                    "VALUES (?, ?, ?, ?, ?, ?)", (w.d2, account_id and w.member, address, w.owner, T0, T0 + 300))


def test_the_address_of_an_offer_never_changes(w):  # noqa: F811
    made(w, NEW)
    with pytest.raises(sqlite3.IntegrityError, match="offer_fixed"):
        w.c.execute("UPDATE devices_offers SET address = 'other@example.org'")


def test_the_step_down_and_up_again_keeps_the_offers_to_accounts_and_every_rule(w):  # noqa: F811
    w.apply(w.owner, w.preview(w.owner, w.d2, "device.offer", account_id=w.member)[1], key="k-1")
    made(w, NEW, "k-2")
    before = w.rows("SELECT * FROM sqlite_master WHERE tbl_name = 'devices_offers' ORDER BY name")
    assert migr.down(w.c, DEVICES, 7) == [10, 9, 8]
    assert w.rows("SELECT seq, state FROM devices_offers") == [(1, "withdrawn")]
    with pytest.raises(sqlite3.IntegrityError, match="offer_closed"):
        w.c.execute("UPDATE devices_offers SET state = 'expired'")
    migr.up(w.c, DEVICES)
    after = w.rows("SELECT * FROM sqlite_master WHERE tbl_name = 'devices_offers' ORDER BY name")
    assert [(r[0], r[1], r[4]) for r in after] == [(r[0], r[1], r[4]) for r in before]
