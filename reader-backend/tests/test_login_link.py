"""The sign-in link pages (Reader API drafts 18 and 19): opening a link approves nothing, the confirmation is a form post under
the login Origin rule, the session comes only from the confirmation code (draft 19), and the token never
reaches a log line or a cache."""
import asyncio
import logging

import pytest

from mecon_reader_backend.app import COOKIE, PREFIX
from mecon_reader_backend.ports import CoreError
from replay import FOREIGN_ORIGIN
from test_facade import Rig, run

LINK = PREFIX + "/login/link"
FORM = {"Content-Type": "application/x-www-form-urlencoded"}


def start(rig, c):
    async def go():
        r = await c.post(PREFIX + "/login", json={"email": rig.world.users["alice"].email})
        assert r.status_code == 202
        return r.json()["request_id"]
    return go()


def assert_page(r, status):
    assert r.status_code == status, r.text
    assert r.headers["content-type"].startswith("text/html")
    assert r.headers["cache-control"] == "no-store"
    assert r.headers["referrer-policy"] == "no-referrer"
    csp = r.headers["content-security-policy"]
    assert "default-src 'none'" in csp and "form-action 'self'" in csp and "frame-ancestors 'none'" in csp
    assert "<script>" not in r.text and "style=" not in r.text and "<style" not in r.text
    assert r.text.count("<script") == r.text.count(f'<script src="{LINK}/script.js"></script>')
    assert "set-cookie" not in r.headers


@pytest.mark.parametrize("query", ["", "?token=" + "a" * 43])
def test_opening_a_link_shows_an_empty_form_and_changes_nothing(query):
    # The token is in the URL fragment, which no browser sends; a query token (draft 18) is ignored.
    rig = Rig()

    async def go():
        async with rig.client() as c:
            rid = await start(rig, c)
            token = rig.core.login_link(rid)
            r = await c.get(LINK + query.replace("a" * 43, token))
            assert_page(r, 200)
            assert f'action="{LINK}"' in r.text and 'name="token" value=""' in r.text and 'method="post"' in r.text
            assert token not in r.text and f'<script src="{LINK}/script.js"></script>' in r.text
            assert rig.world.logins[rid].state == "pending" and not rig.world.links[token].used
    run(go())


def test_the_link_script_moves_the_fragment_token_into_the_form():
    rig = Rig()

    async def go():
        async with rig.client() as c:
            r = await c.get(LINK + "/script.js")
            assert r.status_code == 200 and r.headers["content-type"].startswith("text/javascript")
            assert r.headers["cache-control"] == "no-store" and r.headers["x-content-type-options"] == "nosniff"
            assert "location.hash" in r.text and "history.replaceState" in r.text and "fetch" not in r.text
    run(go())


def test_confirming_a_login_link_shows_the_code_and_only_the_code_signs_the_reader_in():
    rig = Rig()

    async def go():
        async with rig.client() as reader, rig.client() as phone, rig.client() as attacker:
            rid = await start(rig, reader)
            token = rig.core.login_link(rid)
            r = await phone.post(LINK, content=f"token={token}", headers=FORM)
            assert_page(r, 200)
            code = rig.world.logins[rid].code
            assert f"<strong>{code}</strong>" in r.text and COOKIE not in phone.cookies
            again = await phone.post(LINK, content=f"token={token}", headers=FORM)
            assert_page(again, 404)
            # Whoever holds only the request id sees approved, gets no cookie and cannot finish without the code.
            poll = await attacker.get(f"{PREFIX}/login/{rid}")
            assert poll.json()["state"] == "approved" and "set-cookie" not in poll.headers
            wrong = await attacker.post(f"{PREFIX}/login/{rid}/confirm", json={"code": "0000OOOO"})
            assert wrong.status_code == 422 and wrong.json()["code"] == "code_rejected"
            assert wrong.json()["attempts_left"] == 4 and "set-cookie" not in wrong.headers
            ok = await reader.post(f"{PREFIX}/login/{rid}/confirm", json={"code": code.lower()})
            assert ok.status_code == 204 and COOKIE in ok.headers["set-cookie"]
            assert (await reader.get(PREFIX + "/session")).status_code == 200
            assert (await reader.post(f"{PREFIX}/login/{rid}/confirm", json={"code": code})).status_code == 404
    run(go())


@pytest.mark.parametrize("body", [{}, {"code": ""}, {"code": "x" * 33}, {"code": 5}, {"code": "A", "x": 1}, []])
def test_a_confirm_body_outside_the_schema_is_422_invalid(body):
    rig = Rig()

    async def go():
        async with rig.client() as c:
            rid = await start(rig, c)
            r = await c.post(f"{PREFIX}/login/{rid}/confirm", json=body)
            assert r.status_code == 422 and r.json()["code"] == "invalid"
    run(go())


def test_a_mailed_invitation_activates_and_signs_no_one_in():
    rig = Rig()

    async def go():
        async with rig.client() as c:
            token = rig.core.invite_link("newcomer@example.test")
            r = await c.post(LINK, content=f"token={token}", headers=FORM)
            assert_page(r, 200)
            assert COOKIE not in c.cookies and (await c.get(PREFIX + "/session")).status_code == 401
            assert_page(await c.post(LINK, content=f"token={token}", headers=FORM), 404)
    run(go())


def test_a_sign_in_link_signs_the_confirming_browser_in_with_a_303():
    rig = Rig(cookie_secure=True, reader_home="/reader/")

    async def go():
        async with rig.client() as c:
            token = rig.core.sign_in_link("alice")
            r = await c.post(LINK, content=f"token={token}", headers=FORM)
            assert r.status_code == 303 and r.headers["location"] == "/reader/"
            assert r.headers["cache-control"] == "no-store" and r.content == b""
            cookie = r.headers["set-cookie"]
            assert cookie.startswith(COOKIE + "=") and "HttpOnly" in cookie and "Secure" in cookie
            assert "samesite=strict" in cookie.lower() and "Path=/" in cookie
            s = await c.get(PREFIX + "/session")
            assert s.status_code == 200 and s.json()["user"]["display_name"]
    run(go())


@pytest.mark.parametrize("headers", [{"Origin": FOREIGN_ORIGIN}, {"Origin": FOREIGN_ORIGIN, "Sec-Fetch-Site": "cross-site"},
                                     {"Origin": "null"}])
def test_a_confirmation_from_another_origin_is_the_403_page_and_uses_nothing(headers):
    rig = Rig()

    async def go():
        async with rig.client() as c:
            token = rig.core.sign_in_link("alice")
            r = await c.post(LINK, content=f"token={token}", headers=FORM | headers)
            assert_page(r, 403)
            assert not rig.world.links[token].used
    run(go())


def test_the_precheck_refuses_a_foreign_confirmation_before_the_core():
    rig = Rig()
    calls = []
    inner = rig.core.approve_link

    async def recording(token, **kw):
        calls.append(kw)
        return await inner(token, **kw)
    rig.core.approve_link = recording

    async def go():
        async with rig.client() as c:
            token = rig.core.sign_in_link("alice")
            r = await c.post(LINK, content=f"token={token}", headers=FORM | {"Origin": FOREIGN_ORIGIN})
            assert_page(r, 403)
            assert calls == []  # refused by the facade, the core never asked
            assert not rig.world.links[token].used
    run(go())


def test_the_core_applies_the_origin_rule_without_the_precheck():
    rig = Rig(login_origin_precheck=False)

    async def go():
        async with rig.client() as c:
            token = rig.core.sign_in_link("alice")
            r = await c.post(LINK, content=f"token={token}", headers=FORM | {"Origin": FOREIGN_ORIGIN})
            assert_page(r, 403)
            assert not rig.world.links[token].used
    run(go())


@pytest.mark.parametrize("content,ctype", [
    ("token={t}", "application/json"),
    ("token={t}", "text/plain"),
    ("token={t}&token={t}", "application/x-www-form-urlencoded"),
    ("token={t}&extra=1", "application/x-www-form-urlencoded"),
    ("tok={t}", "application/x-www-form-urlencoded"),
    ("token=" + "a" * 4100, "application/x-www-form-urlencoded"),
    ("token=%FF%FE" + "a" * 20, "application/x-www-form-urlencoded"),
    ("", "application/x-www-form-urlencoded"),
])
def test_a_form_that_is_not_exactly_one_token_is_the_404_page_and_uses_nothing(content, ctype):
    rig = Rig()

    async def go():
        async with rig.client() as c:
            token = rig.core.sign_in_link("alice")
            r = await c.post(LINK, content=content.replace("{t}", token), headers={"Content-Type": ctype})
            assert_page(r, 404)
            assert not rig.world.links[token].used
    run(go())


@pytest.mark.parametrize("error,status,retry_after", [
    (CoreError("throttled", "rate_limited", retry_after_s=42), 429, "42"),
    (CoreError("unavailable", "core_unavailable"), 503, None),
    (CoreError("forbidden", "session_ended"), 503, None),
    (asyncio.TimeoutError(), 503, None),
    (RuntimeError("boom"), 503, None),
])
def test_core_refusals_become_pages(error, status, retry_after):
    rig = Rig()

    async def refuse(*a, **k):
        raise error
    rig.core.approve_link = refuse

    async def go():
        async with rig.client() as c:
            r = await c.post(LINK, content="token=" + "a" * 43, headers=FORM)
            assert_page(r, status)
            assert r.headers.get("retry-after") == retry_after
    run(go())


def test_the_token_never_reaches_a_log_line(caplog):
    caplog.set_level(logging.DEBUG)
    rig = Rig()

    async def boom(*a, **k):
        raise RuntimeError("boom")

    async def go():
        async with rig.client() as c:
            rid = await start(rig, c)
            token = rig.core.login_link(rid)
            await c.get(LINK, params={"token": token})
            await c.post(LINK, content=f"token={token}", headers=FORM)
            rig.core.approve_link = boom
            await c.post(LINK, content=f"token={token}", headers=FORM)
            return token
    token = run(go())
    # The facade's own log lines (the test client logs its request URLs on its own logger).
    mine = [rec.getMessage() for rec in caplog.records if rec.name.startswith("mecon_reader_backend")]
    assert mine and not any(token in m for m in mine)
