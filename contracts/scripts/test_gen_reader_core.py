"""Tests of gen_reader_core.py. Run from contracts/:   python3 -m unittest scripts/test_gen_reader_core.py"""
import copy
import pathlib
import sys
import unittest

import yaml

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import gen_reader_core as g  # noqa: E402

OVERLAY = g.load(g.ROOT / g.CORE / "overlay.yaml")
PROSE = g.read_prose((g.ROOT / g.CORE / "overlay.md").read_text(encoding="utf-8"))
API = (g.ROOT / g.API).read_text(encoding="utf-8")


def build(api=API, overlay=None, prose=None):
    return g.Generator(api, overlay or copy.deepcopy(OVERLAY), dict(prose or PROSE)).render()


def edited(text, old, new):
    assert text.count(old) == 1, f"{text.count(old)} matches of {old!r}"
    return text.replace(old, new)


class Generated(unittest.TestCase):
    def test_the_committed_document_is_the_generated_one(self):
        self.assertEqual((g.ROOT / g.CORE / "openapi.yaml").read_text(encoding="utf-8"), g.generate())

    def test_the_overlay_stays_under_300_lines(self):
        self.assertLess(len((g.ROOT / g.CORE / "overlay.yaml").read_text(encoding="utf-8").splitlines()), 300)

    def test_a_reader_api_schema_change_reaches_the_core_with_no_overlay_edit(self):
        doc = yaml.safe_load(build(edited(API, "enum: [spam, abuse, harassment, illegal, other]",
                                          "enum: [spam, abuse, harassment, illegal, fraud, other]")))
        self.assertIn("fraud", doc["components"]["schemas"]["ReportReason"]["enum"])

    def test_every_shared_schema_is_reader_apis_text(self):
        api, core = g.schema_blocks(API), g.schema_blocks(build())
        shared = [n for n in core if n in api and n not in OVERLAY["schemas"]]
        self.assertGreater(len(shared), 50)
        for name in shared:
            self.assertEqual(core[name], api[name], name)


class Requests(unittest.TestCase):
    def setUp(self):
        self.schemas = yaml.safe_load(build())["components"]["schemas"]

    def test_path_query_key_and_body_become_members(self):
        self.assertEqual(self.schemas["RemoveContactRequest"]["required"], ["caller", "contact_id", "identity_id", "idempotency_key"])
        self.assertEqual(self.schemas["UpdateContactRequest"]["required"], ["caller", "contact_id", "request"])
        self.assertEqual(self.schemas["AddChannelRequest"]["required"], ["caller", "idempotency_key", "request"])

    def test_page_members_are_optional_and_the_csrf_header_is_dropped(self):
        page = self.schemas["PageRequest"]
        self.assertEqual((page["required"], list(page["properties"])), (["caller"], ["caller", "cursor", "limit"]))
        self.assertNotIn("X-CSRF-Token", str(self.schemas["AddContactRequest"]))

    def test_every_request_refuses_unknown_members(self):
        for name, schema in self.schemas.items():
            if name.endswith("Request") and name not in g.yaml.safe_load(API)["components"]["schemas"]:
                self.assertIs(schema["additionalProperties"], False, name)


class Refused(unittest.TestCase):
    """An overlay that no longer fits is an error, never a silently different document."""

    def refuse(self, message, **kw):
        with self.assertRaisesRegex(g.OverlayError, message):
            build(**kw)

    def test_prose_for_nothing(self):
        self.refuse("no operation, response or schema for getNothing", prose=PROSE | {"getNothing": "x"})

    def test_an_operation_without_prose(self):
        self.refuse("no section logout", prose={k: v for k, v in PROSE.items() if k != "logout"})

    def test_an_operation_reader_api_lost(self):
        self.refuse("listDevices: core_only", api=edited(API, "operationId: listDevices\n", "operationId: listGadgets\n"))

    def test_an_operation_reader_api_gained(self):
        self.refuse("readEvents: core_only", api=edited(API, "operationId: streamEvents\n", "operationId: readEvents\n"))

    def test_two_operations_that_disagree_on_one_body(self):
        overlay = copy.deepcopy(OVERLAY)
        overlay["operations"]["listChannels"]["body"] = "PageRequest"
        self.refuse("listChannels: PageRequest would differ", overlay=overlay)

    def test_a_path_used_twice(self):
        overlay = copy.deepcopy(OVERLAY)
        overlay["operations"]["listChannels"]["path"] = overlay["operations"]["listContacts"]["path"]
        self.refuse("is taken", overlay=overlay)

    def test_an_unknown_schema(self):
        overlay = copy.deepcopy(OVERLAY)
        overlay["also"] = ["Nothing"]
        self.refuse("Nothing is neither", overlay=overlay)

    def test_a_reader_api_schema_that_reaches_a_name_the_overlay_defines(self):
        overlay = copy.deepcopy(OVERLAY)
        overlay["schemas"]["OpaqueId"] = {"type": "string"}
        self.refuse("which the overlay defines otherwise", overlay=overlay)

    def test_examples_without_a_schema(self):
        overlay = copy.deepcopy(OVERLAY)
        overlay["operations"]["logout"]["responses"][409] = {"conflict": "refusal-conflict.json"}
        self.refuse("logout 409: examples without a schema", overlay=overlay)

    def test_a_description_given_twice(self):
        overlay = copy.deepcopy(OVERLAY)
        overlay["schemas"]["CallerRef"]["description"] = "x"
        self.refuse("CallerRef has a description", overlay=overlay)

    def test_repeated_keys_and_sections(self):
        with self.assertRaisesRegex(g.OverlayError, "a is given twice"):
            yaml.load("a: 1\na: 2\n", g.Loader)
        with self.assertRaisesRegex(g.OverlayError, "section a is given twice"):
            g.read_prose("<!-- a -->\nx\n<!-- a -->\ny\n")
        with self.assertRaisesRegex(g.OverlayError, "section a is empty"):
            g.read_prose("<!-- a -->\n\n")


if __name__ == "__main__":
    unittest.main()
