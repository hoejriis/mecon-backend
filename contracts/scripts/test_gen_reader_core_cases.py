"""Tests of gen_reader_core_cases.py. Run from contracts/:   python3 -m unittest scripts/test_gen_reader_core_cases.py"""
import copy
import json
import pathlib
import sys
import tempfile
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import gen_reader_core as g  # noqa: E402
import gen_reader_core_cases as c  # noqa: E402

DOC = g.yaml.safe_load(g.generate())
WORLDS = json.loads((g.ROOT / c.CORE_CASES / "worlds.json").read_text(encoding="utf-8"))
CORE = c.Core(DOC, WORLDS)
API = c.read_cases(g.ROOT / c.API_CASES)
OWN = c.read_cases(g.ROOT / c.CORE_CASES, skip=("shared.json",))
INDEX = g.load(g.ROOT / c.INDEX)
SIGN_IN = {"action": "sign-in", "args": {"client": "phone", "user": "alice"}}


def ask(operation="listContacts", status=200, schema="ContactList", expect=None, **request):
    return {"as": "phone", "request": {"operation": operation, **request},
            "expect": {"status": status, "schema": schema, **(expect or {})}}


def case(*steps, world="contact-channel-writes"):
    return {"id": "x-01", "title": "x", "world": world, "steps": [SIGN_IN, *steps]}


def last(*steps, **kw):
    return c.core_steps(case(*steps), CORE, **kw)[-1]


class Rules(unittest.TestCase):
    def test_the_committed_file_is_the_generated_one(self):
        self.assertEqual((g.ROOT / c.OUTPUT).read_text(encoding="utf-8"), c.generate(g.ROOT, INDEX, DOC))

    def test_a_sign_in_is_the_callers_two_captures(self):
        self.assertEqual(c.core_steps(case(), CORE), [
            {"action": "issue-session", "args": {"user": "alice"}, "capture": "phone_ref"},
            {"action": "user-id", "args": {"user": "alice"}, "capture": "phone_uid"}])

    def test_a_request_has_the_caller_the_parameters_the_key_and_the_body(self):
        caller = {"user_id": "${phone_uid}", "session_ref": "${phone_ref}"}
        add = last(ask("addContact", 201, "ContactWrite", headers={"Idempotency-Key": "k"}, body={"identity_id": "i"}))
        self.assertEqual(add["request"], {"operation": "addContact", "body": {
            "caller": caller, "idempotency_key": "k", "request": {"identity_id": "i"}}})
        remove = last(ask("removeContact", schema="ContactWrite", path={"contact_id": "a"}, query={"identity_id": "i"}, headers={"Idempotency-Key": "k"}))
        self.assertEqual(remove["request"], {"operation": "removeContact", "body": {
            "caller": caller, "contact_id": "a", "identity_id": "i", "idempotency_key": "k"}})

    def test_a_key_the_cores_request_lacks_is_left_out(self):
        self.assertNotIn("idempotency_key", last(ask("createSendAttempt", 201, "SendAttempt", headers={"Idempotency-Key": "k"}, body={}))["request"]["body"])

    def test_a_target_is_one_member(self):
        query = {"identity_id": "i", "target_kind": "contact", "target_id": "t"}
        body = last(ask("getSendOptions", schema="SendOptions", query=query))["request"]["body"]
        self.assertEqual({k: v for k, v in body.items() if k != "caller"}, {"identity_id": "i", "target": {"kind": "contact", "id": "t"}})

    def test_a_client_that_never_signed_in_is_not_the_cores(self):
        self.assertEqual(len(c.core_steps(case(ask() | {"as": "stranger"}), CORE)), 2)

    def test_an_unauthenticated_answer_is_an_ended_session(self):
        self.assertEqual(last(ask(status=401, schema="Error"))["expect"], {"status": 403, "schema": "Refusal", "body": {"/code": "session_ended"}})

    def test_a_refusal_has_the_cores_schema(self):
        expect = last(ask("createChannelInvite", 429, "Throttled", {"headers": {"Retry-After": "present"}}, body={}))["expect"]
        self.assertEqual(expect, {"status": 429, "schema": "ThrottledRefusal"})

    def test_a_broken_body_or_parameter_is_malformed(self):
        too_long = ask("removeContact", 422, "Error", {"body": {"/code": "invalid"}}, path={"contact_id": "a"}, query={"identity_id": "x" * 500})
        for step in (ask("addContact", 422, "Error", body={}, invalid=True), too_long):
            out = last(step)
            self.assertIs(out["request"]["invalid"], True)
            self.assertEqual(out["expect"]["body"], {"/code": "malformed_request", "/retryable": False})
            self.assertEqual(len(c.core_steps(case(step), CORE, valid_only=True)), 2)

    def test_the_source_is_not_changed(self):
        source = c.read_cases(g.ROOT / c.API_CASES)
        before = copy.deepcopy(source)
        c.render(source, OWN, INDEX, DOC, WORLDS)
        self.assertEqual(source, before)


class Refused(unittest.TestCase):
    def refuse(self, message, *steps, **kw):
        with self.assertRaisesRegex(c.CaseError, message):
            c.core_steps(case(*steps, **kw), CORE)

    def test_what_has_no_counterpart(self):
        self.refuse("no counterpart for the action receive-direct", {"action": "receive-direct", "args": {}})
        self.refuse("no counterpart for the action end-session", {"action": "end-session", "args": {"client": "phone"}})
        self.refuse("neither an action nor a request", {"observe": "pushes", "expect": {"count": 0}})
        self.refuse("the header Origin is the facade's", ask(headers={"Origin": "https://x.example"}))
        self.refuse("no counterpart for the request's csrf", ask(csrf="absent"))
        self.refuse("no counterpart for parallel", ask() | {"parallel": 2})
        self.refuse("the core has no getSession", ask("getSession"))
        self.refuse("a target in part", ask("getSendOptions", query={"identity_id": "i", "target_kind": "contact"}))
        self.refuse("declares no 418", ask(status=418))
        self.refuse("no world nowhere", world="nowhere")

    def render(self, message, own=None, index=None):
        with self.assertRaisesRegex(c.CaseError, message):
            c.render(API, own or OWN, index or INDEX, DOC, WORLDS)

    def test_a_hand_written_copy_of_a_reader_api_case(self):
        for api_id, valid_only in (("contacts-04", False), ("contacts-20", True)):
            text = json.dumps(c.core_steps(API[api_id], CORE, valid_only)).replace("alice_uid", "me_uid").replace("alice_ref", "me_ref")
            copied = {"id": "writes-99", "title": "other words", "world": API[api_id]["world"], "steps": json.loads(text)}
            self.render(f"writes-99 repeats reader-api's {api_id}", own=OWN | {"writes-99": copied})

    def test_an_id_in_two_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            for name in ("a.json", "b.json"):
                (pathlib.Path(tmp) / name).write_text(json.dumps({"cases": [case()]}), encoding="utf-8")
            with self.assertRaisesRegex(c.CaseError, "b.json: x-01 is given twice"):
                c.read_cases(pathlib.Path(tmp))

    def test_an_index_that_does_not_fit(self):
        cases = INDEX["cases"]
        self.render("names contacts-99, which reader-api does not have", index={"cases": cases | {"writes-02": "contacts-99"}})
        self.render("names a reader-api case twice", index={"cases": cases | {"writes-99": "contacts-04"}})
        self.render("writes-52 is both", index={"cases": cases | {"writes-52": "contacts-01"}})
        self.render("a case in both", index={"cases": cases, "valid_only": {"writes-02": "contacts-04"}})
        self.render("an unknown list", index={"cases": cases, "other": {}})


if __name__ == "__main__":
    unittest.main()
