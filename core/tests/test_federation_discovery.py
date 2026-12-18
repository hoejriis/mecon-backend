"""Endpoint discovery (Issue #177, ``contracts/endpoint-discovery/v1`` draft.3, ``contracts/reader-core/v1`` draft.17): the
``[endpoints]`` config, the start's refusals, the two signed catalogue forms, the identity answer and its host allowlist,
and the two routes.

Every key is made from a label, as the contract's fixtures are: the seed of a label is the SHA-256 of
``mecon-test-seed:<label>``. Every host is a reserved example name or a documentation address; nothing is valid anywhere.
The JCS port and the signatures are checked against ``contracts/endpoint-discovery/v1/fixtures/wire.json`` (real Ed25519
vectors) and with ``cryptography`` independently of the code under test."""
from __future__ import annotations

import base64
import hashlib
import json
import os
import pathlib

import pytest
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey
from starlette.testclient import TestClient

from helpers import make_cfg
from identity_helpers import identity_cfg
from mecon_core.app import build_discovery, create_app
from mecon_core.config import ConfigError, DeploymentConfig, EndpointsConfig, SignerConfig, load, parse
from mecon_core.errors import StartRefused
from mecon_core.federation import api as F
from mecon_core.federation import discovery as D
from mecon_core.identity import api as identity_api
from mecon_core.jobs import api as jobs_api
from mecon_core.keyfile import write_seed_file
from mecon_core.service import Core

CONTRACT_DIR = pathlib.Path(__file__).resolve().parents[2] / "contracts/endpoint-discovery/v1"
WIRE = json.loads((CONTRACT_DIR / "fixtures/wire.json").read_text())
CATALOGUE_SCHEMA = json.loads((CONTRACT_DIR / "schemas/catalogue.schema.json").read_text())
IDENTITY_SCHEMA = json.loads((CONTRACT_DIR / "schemas/identity.schema.json").read_text())

T0 = 1_900_000_000
INSTANCE_ID = "inst-cloud"


def seed(label: str) -> bytes:
    return hashlib.sha256(b"mecon-test-seed:" + label.encode()).digest()


def priv(label: str) -> Ed25519PrivateKey:
    return Ed25519PrivateKey.from_private_bytes(seed(label))


def raw_pub(key: Ed25519PrivateKey) -> bytes:
    return key.public_key().public_bytes_raw()


def pub(label: str) -> str:
    return D.b64u(raw_pub(priv(label)))


def unb64u(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def verify(public_text: str, doc: dict, key_name: str = "signature") -> None:
    """Independent of the code under test: Ed25519 over the JCS text of the document without its signature."""
    body = {k: v for k, v in doc.items() if k != key_name}
    Ed25519PublicKey.from_public_bytes(unb64u(public_text)).verify(unb64u(doc[key_name]), D.jcs(body))


# ---- a small JSON Schema checker (the core has no jsonschema dependency): what the two contract schemas use ----------------

def check_schema(schema: dict, value, root: dict, where: str = "$") -> list[str]:
    import re
    if "$ref" in schema:
        node = root
        for part in schema["$ref"].lstrip("#/").split("/"):
            node = node[part]
        return check_schema({**node, **{k: v for k, v in schema.items() if k != "$ref"}}, value, root, where)
    bad: list[str] = []
    if "oneOf" in schema:
        ok = [s for s in schema["oneOf"] if not check_schema(s, value, root, where)]
        if len(ok) != 1:
            bad.append(f"{where}: matches {len(ok)} of oneOf")
    if "const" in schema and value != schema["const"]:
        bad.append(f"{where}: not {schema['const']!r}")
    if "enum" in schema and value not in schema["enum"]:
        bad.append(f"{where}: not in enum")
    t = schema.get("type")
    if t == "object":
        if not isinstance(value, dict):
            return bad + [f"{where}: not an object"]
        for r in schema.get("required", []):
            if r not in value:
                bad.append(f"{where}: missing {r}")
        props = schema.get("properties", {})
        if schema.get("additionalProperties") is False:
            bad += [f"{where}: unexpected {k}" for k in value if k not in props]
        for k, s in props.items():
            if k in value:
                bad += check_schema(s, value[k], root, f"{where}.{k}")
    elif t == "array":
        if not isinstance(value, list):
            return bad + [f"{where}: not an array"]
        if len(value) < schema.get("minItems", 0) or len(value) > schema.get("maxItems", 10**9):
            bad.append(f"{where}: length {len(value)}")
        for i, v in enumerate(value):
            bad += check_schema(schema.get("items", {}), v, root, f"{where}[{i}]")
    elif t == "string":
        if not isinstance(value, str):
            return bad + [f"{where}: not a string"]
        if "pattern" in schema and not re.search(schema["pattern"], value):
            bad.append(f"{where}: pattern")
        if len(value) < schema.get("minLength", 0):
            bad.append(f"{where}: too short")
    elif t == "integer":
        if type(value) is not int or value < schema.get("minimum", -(10**30)):
            bad.append(f"{where}: not an integer of the minimum")
    return bad


def valid(schema: dict, doc: dict) -> None:
    assert check_schema(schema, doc, schema) == []


def test_the_schema_checker_itself_refuses_what_it_should():
    """A checker that accepts everything proves nothing: a broken catalogue and a broken identity fail it."""
    good = {"contract": "mecon-endpoint-discovery/1.0.0-draft.3", "deployment_id": "dep_" + "a" * 32, "instance_id": "i",
            "host": "h.example.test", "nonce": "abcdefgh", "authz_age_s": 0, "id_scope": "instance",
            "catalogue_version": 1, "signature": "A" * 86}
    assert check_schema(IDENTITY_SCHEMA, good, IDENTITY_SCHEMA) == []
    for bad in ({**good, "nonce": "short"}, {**good, "id_scope": "x"}, {**good, "extra": 1}, {**good, "signature": "A" * 85},
                {k: v for k, v in good.items() if k != "host"}, {**good, "catalogue_version": 0}):
        assert check_schema(IDENTITY_SCHEMA, bad, IDENTITY_SCHEMA)
    assert check_schema(CATALOGUE_SCHEMA, {"contract": "x"}, CATALOGUE_SCHEMA)


# ---- RFC 8785 and the contract's wire vectors -------------------------------------------------------------------------

def test_the_jcs_port_reproduces_every_canonical_string_of_wire_json():
    signed = [v for v in WIRE["vectors"] if v["kind"] == "signed_document"]
    assert len(signed) == 5
    for v in signed:
        body = {k: x for k, x in v["document"].items() if k != "signature"}
        assert D.canonical(body) == v["jcs"], v["id"]


def test_jcs_orders_keys_by_utf16_code_unit_not_by_code_point():
    # U+10000 is the surrogate pair D800 DC00 in UTF-16, so it sorts before U+E000; by code point it sorts after.
    assert D.canonical({"": 1, "\U00010000": 2}) == '{"\U00010000":2,"":1}'
    assert D.canonical({"b": [1, {"z": None, "a": True}], "a": "é"}) == '{"a":"é","b":[1,{"a":true,"z":null}]}'
    assert D.canonical(1e21) == "1e+21" and D.canonical(0.5) == "0.5" and D.canonical(-0.0) == "0"
    with pytest.raises(TypeError):
        D.canonical({"x": object()})


def test_wire_vector_keys_signatures_and_deployment_id_reproduce_with_the_code_here():
    keys = {k["label"]: k for k in next(v for v in WIRE["vectors"] if v["id"] == "w-01")["keys"]}
    for k in keys.values():
        assert hashlib.sha256(b"mecon-test-seed:" + k["label"].encode()).hexdigest() == k["seed_hex"]
        assert D.b64u(raw_pub(Ed25519PrivateKey.from_private_bytes(bytes.fromhex(k["seed_hex"])))) == k["public_key"]
    genesis = unb64u(keys["genesis"]["public_key"])
    assert D.deployment_id_of_genesis(genesis) == WIRE["vectors"][0]["deployment_id"]
    link = next(v for v in WIRE["vectors"] if v["id"] == "w-02")
    assert D.b64u(priv("genesis").sign(D.jcs({"from": link["document"]["from"], "to": link["document"]["to"]}))) \
        == link["signature"]


def wire_world(tmp_path):
    """The contract's own Deployment (genesis, a second root, instance C1 = ``instance-cloud``) through the real loader."""
    full = next(v for v in WIRE["vectors"] if v["id"] == "w-03")["document"]
    spec = {k: v for k, v in full.items() if k not in ("contract", "form", "signature")}
    root_file, inst_file, spec_file = tmp_path / "root", tmp_path / "inst", tmp_path / "spec.json"
    write_seed_file(str(root_file), seed("root-2"))
    write_seed_file(str(inst_file), seed("instance-cloud"))
    spec_file.write_text(json.dumps(spec))
    root = F.load_root_key(str(root_file))
    cfg = EndpointsConfig(str(spec_file), str(inst_file), "C1")
    return F.load_discovery(cfg, spec["deployment_id"], root)


def test_wire_json_seeds_give_the_vectors_catalogues_byte_for_byte(tmp_path):
    disc = wire_world(tmp_path)
    full = next(v for v in WIRE["vectors"] if v["id"] == "w-03")["document"]
    public = next(v for v in WIRE["vectors"] if v["id"] == "w-04")["document"]
    assert disc.catalogue("full") == full  # the pinned endpoint at an address literal stays in the full form
    assert disc.catalogue("public") == public  # and is the one thing the public form drops
    assert disc.hosts == {"cloud.example.org"}


def test_wire_json_identity_verifies_and_is_the_vectors_text_but_for_the_promise(tmp_path):
    disc = wire_world(tmp_path)
    vec = next(v for v in WIRE["vectors"] if v["id"] == "w-05")["document"]
    got = disc.identity(vec["nonce"], vec["host"])
    assert {k: v for k, v in got.items() if k not in ("id_scope", "signature")} \
        == {k: v for k, v in vec.items() if k not in ("id_scope", "signature")}
    assert got["id_scope"] == "instance" and vec["id_scope"] == "deployment"  # this core promises no shared ids
    verify(pub("instance-cloud"), got)


# ---- a Deployment made here ------------------------------------------------------------------------------------------------

class Env:
    """Files in a temp dir: the root key, the instance key and the catalogue spec, and the Deployment id of the genesis."""

    def __init__(self, tmp_path: pathlib.Path) -> None:
        self.tmp = tmp_path
        self.root_file, self.inst_file, self.spec_file = (tmp_path / n for n in ("root-key", "instance-key", "spec.json"))
        write_seed_file(str(self.root_file), seed("t-root"))
        write_seed_file(str(self.inst_file), seed("t-cloud"))
        self.deployment_id = D.deployment_id_of_genesis(raw_pub(priv("t-genesis")))
        self.spec = self.good_spec()
        self.instance_id = INSTANCE_ID

    def chain(self, frm: str = "t-genesis", to: str = "t-root", signer: str | None = None) -> list[dict]:
        link = {"from": pub(frm), "to": pub(to)}
        return [{**link, "signature": D.b64u(priv(signer or frm).sign(D.jcs(link)))}]

    def good_spec(self) -> dict:
        def ep(i, kind, inst, key, origin, tls=None):
            return {"id": i, "kind": kind, "instance_id": inst, "instance_key": pub(key), "origin": origin,
                    "tls": tls or {"mode": "public_ca"}}
        pin = D.b64u(hashlib.sha256(b"synthetic-spki").digest())
        return {"deployment_id": self.deployment_id, "genesis_key": pub("t-genesis"), "root_key": pub("t-root"),
                "root_chain": self.chain(), "version": 3, "issued_at": T0, "expires_at": T0 + 86400,
                "endpoints": [
                    ep("cloud", "cloud", INSTANCE_ID, "t-cloud", "https://Reader.Example.test"),
                    ep("relay", "proxy", INSTANCE_ID, "t-cloud", "https://relay.example.test:8443"),
                    ep("lan", "local", "inst-lan", "t-lan", "https://192.0.2.20:8443",
                       {"mode": "pinned_spki", "pins": [pin]}),
                    ep("lan-name", "local", "inst-lan", "t-lan", "https://lan.example.test",
                       {"mode": "pinned_spki", "pins": [pin]}),
                    ep("short", "local", "inst-other", "t-other", "https://198.51.100.7"),
                ],
                "revoked_instances": ["inst-gone"]}

    def cfg(self) -> EndpointsConfig:
        self.spec_file.write_text(json.dumps(self.spec))
        return EndpointsConfig(str(self.spec_file), str(self.inst_file), self.instance_id)

    def load(self) -> D.Discovery:
        return F.load_discovery(self.cfg(), self.deployment_id, F.load_root_key(str(self.root_file)))


@pytest.fixture
def env(tmp_path) -> Env:
    return Env(tmp_path)


# ---- the start's refusals: one test each --------------------------------------------------------------------------------

def refused(env: Env, match: str) -> None:
    with pytest.raises(D.DiscoveryRefused, match=match):
        env.load()


def test_the_good_spec_starts(env):
    disc = env.load()
    assert disc.version == 3 and disc.instance_id == INSTANCE_ID and disc.deployment_id == env.deployment_id


def test_refuses_a_deployment_id_that_is_not_the_configured_one(env):
    env.spec["deployment_id"] = "dep_" + "1" * 32
    refused(env, r"not \[deployment\]\.deployment_id")


def test_refuses_a_deployment_id_that_is_not_the_hash_of_the_genesis_key(env):
    other = "dep_" + "2" * 32  # configured and written alike, so only the derivation can catch it
    env.deployment_id = other
    env.spec["deployment_id"] = other
    refused(env, "not derived from genesis_key")


GIVEN_ID = "dep_5b0e7c19d4a2386f1e90ab34c7d58f26"  # 16 random bytes: what a taken-over Deployment's devices pinned, not a hash


def given_load(env: Env, genesis_hex: str | None = None) -> D.Discovery:
    """The Deployment of ``env`` as one taken over from another peer: its id is the given one, ``genesis_hex`` the stored key."""
    env.deployment_id = GIVEN_ID
    env.spec["deployment_id"] = GIVEN_ID
    cfg = env.cfg()
    return F.load_discovery(cfg, GIVEN_ID, F.load_root_key(str(env.root_file)),
                            given_genesis_hex=raw_pub(priv("t-genesis")).hex() if genesis_hex is None else genesis_hex)


def test_a_deployment_made_here_is_served_without_an_id_form(env):
    disc = env.load()
    for form in ("full", "public"):
        assert "deployment_id_form" not in disc.catalogue(form)


def test_an_imported_deployment_is_served_with_the_given_id_form_in_both_forms_and_signed_over_it(env):
    disc = given_load(env)
    for form in ("full", "public"):
        doc = disc.catalogue(form)
        assert doc["deployment_id"] == GIVEN_ID and doc["deployment_id_form"] == "given"
        assert D.deployment_id_of_genesis(unb64u(doc["genesis_key"])) != doc["deployment_id"]
        valid(CATALOGUE_SCHEMA, doc)
        verify(pub("t-root"), doc)
        # The signature covers the member: a copy without it does not verify.
        bare = {k: v for k, v in doc.items() if k != "deployment_id_form"}
        with pytest.raises(InvalidSignature):
            verify(pub("t-root"), bare)


def test_an_imported_deployment_still_needs_its_stored_genesis_key(env):
    with pytest.raises(D.DiscoveryRefused, match="not the genesis key this Deployment was imported with"):
        given_load(env, genesis_hex=raw_pub(priv("t-other")).hex())


def test_a_given_id_is_not_accepted_without_the_import_marker(env):
    env.deployment_id = GIVEN_ID
    env.spec["deployment_id"] = GIVEN_ID
    refused(env, "not derived from genesis_key")


def test_the_derivation_is_the_first_32_hex_digits_of_the_sha256(env):
    assert env.deployment_id == "dep_" + hashlib.sha256(raw_pub(priv("t-genesis"))).hexdigest()[:32]
    assert len(env.deployment_id) == 36


def test_refuses_a_chain_link_whose_signature_is_not_the_genesis_keys(env):
    env.spec["root_chain"] = env.chain(signer="t-other")
    refused(env, r"root_chain\[0\]: the signature does not verify")


def test_refuses_a_chain_link_signed_over_other_bytes(env):
    link = env.chain()[0]
    link["signature"] = D.b64u(priv("t-genesis").sign(D.jcs({"from": link["from"], "to": pub("t-other")})))
    env.spec["root_chain"] = [link]
    refused(env, "the signature does not verify")


def test_refuses_a_chain_that_does_not_leave_the_genesis_key(env):
    env.spec["root_chain"] = env.chain(frm="t-other", to="t-root")
    refused(env, "does not leave the key the chain reached")


def test_refuses_a_chain_that_does_not_end_at_the_root_key(env):
    env.spec["root_chain"] = env.chain(to="t-other")
    refused(env, "does not lead from genesis_key to root_key")


def test_a_two_link_chain_is_followed_link_by_link(env):
    env.spec["root_chain"] = env.chain("t-genesis", "t-mid") + env.chain("t-mid", "t-root")
    assert env.load().version == 3
    env.spec["root_chain"] = env.chain("t-genesis", "t-mid") + env.chain("t-other", "t-root")
    refused(env, r"root_chain\[1\] does not leave")


def test_a_genesis_that_is_the_root_needs_no_link(env):
    write_seed_file(str(env.tmp / "root2"), seed("t-genesis"))
    env.root_file = env.tmp / "root2"
    env.spec["root_key"], env.spec["root_chain"] = pub("t-genesis"), []
    env.load()


def test_refuses_a_root_key_file_that_is_not_the_catalogues_root_key(env):
    write_seed_file(str(env.tmp / "other-root"), seed("t-other"))
    env.root_file = env.tmp / "other-root"
    refused(env, "root_key is not the public key of")


def test_refuses_an_instance_key_file_that_is_not_the_listed_key(env):
    os.remove(env.inst_file)
    write_seed_file(str(env.inst_file), seed("t-impostor"))
    refused(env, "instance_key_file is not the instance_key")


def test_refuses_when_only_one_of_the_instances_endpoints_lists_another_key(env):
    env.spec["endpoints"][1]["instance_key"] = pub("t-other")
    refused(env, "two keys for one instance_id")


def test_refuses_an_instance_id_no_endpoint_lists(env):
    env.instance_id = "inst-nobody"
    refused(env, "no endpoint lists")


def test_refuses_the_instance_key_being_the_root_key(env):
    os.remove(env.inst_file)
    write_seed_file(str(env.inst_file), seed("t-root"))
    for e in env.spec["endpoints"]:
        if e["instance_id"] == INSTANCE_ID:
            e["instance_key"] = pub("t-root")
    refused(env, "the instance key is the root key")


def many(n: int) -> list[dict]:
    return [{"id": f"e{i}", "kind": "cloud", "instance_id": INSTANCE_ID, "instance_key": pub("t-cloud"),
             "origin": f"https://h{i}.example.test", "tls": {"mode": "public_ca"}} for i in range(n)]


def test_limits_eight_endpoints_unique_ids_three_kinds_https_origins(env):
    env.spec["endpoints"] = many(8)
    env.load()
    env.spec["endpoints"] = many(9)
    refused(env, "not 1 to 8")
    env.spec["endpoints"] = []
    refused(env, "not 1 to 8")
    env.spec["endpoints"] = many(2)
    env.spec["endpoints"][1]["id"] = "e0"
    refused(env, "one id twice")


@pytest.mark.parametrize("change,match", [
    (lambda e: e.update(kind="edge"), "kind is not"),
    (lambda e: e.update(origin="http://h0.example.test"), "origin is not https"),
    (lambda e: e.update(origin="https://h0.example.test/path"), "origin is not https"),
    (lambda e: e.update(origin="https://user@h0.example.test"), "origin is not https"),
    (lambda e: e.update(origin="https://h0.example.test:99999"), "origin is not https"),
    (lambda e: e.update(origin="https://h0.example.test?q=1"), "origin is not https"),
    (lambda e: e.update(origin="https://"), "origin is not https"),
    (lambda e: e.update(id="Bad_Id"), "id is not"),
    (lambda e: e.update(instance_id="has space"), "instance_id is not"),
    (lambda e: e.update(instance_key="short"), "instance_key is not base64url"),
    (lambda e: e.update(tls={"mode": "none"}), "tls is not"),
    (lambda e: e.update(tls={"mode": "pinned_spki", "pins": []}), "1 to 4 pins"),
    (lambda e: e.update(tls={"mode": "pinned_spki", "pins": ["A" * 43] * 5}), "1 to 4 pins"),
    (lambda e: e.update(tls={"mode": "public_ca", "pins": ["A" * 43]}), "holds no other member"),
    (lambda e: e.update(extra=1), "exactly the members"),
    (lambda e: e.update(rtt_hint_ms=-1), "rtt_hint_ms"),
])
def test_refuses_an_endpoint_outside_the_contracts_limits(env, change, match):
    env.spec["endpoints"] = many(2)
    change(env.spec["endpoints"][1])
    refused(env, match)


def test_refuses_a_validity_over_30_days_or_not_after_issue(env):
    env.spec["expires_at"] = T0 + 30 * 86400
    env.load()
    env.spec["expires_at"] = T0 + 30 * 86400 + 1
    refused(env, "within 30 days")
    env.spec["expires_at"] = T0
    refused(env, "within 30 days")


@pytest.mark.parametrize("member,value,match", [
    ("version", 0, "version is not"), ("version", True, "version is not"), ("version", 1.5, "not an integer"),
    ("issued_at", -1, "issued_at"), ("revoked_instances", "x", "revoked_instances"),
    ("revoked_instances", ["a b"], "revoked_instances"), ("genesis_key", "x" * 43 + "=", "genesis_key"),
    ("root_chain", "x", "root_chain"), ("deployment_id", "dep_XYZ", "dep_ and 32"),
])
def test_refuses_a_member_of_the_wrong_shape(env, member, value, match):
    env.spec[member] = value
    if isinstance(value, float):
        env.cfg()
        env.spec_file.write_text(json.dumps(env.spec))
        with pytest.raises(D.DiscoveryRefused, match=match):
            F.load_discovery(EndpointsConfig(str(env.spec_file), str(env.inst_file), INSTANCE_ID), env.deployment_id,
                             F.load_root_key(str(env.root_file)))
        return
    refused(env, match)


def test_the_spec_carries_neither_signature_form_nor_contract_and_nothing_unknown(env):
    for extra in ("signature", "form", "contract", "surprise"):
        env.spec[extra] = "x"
        refused(env, "members are not the spec's")
        del env.spec[extra]
    del env.spec["version"]
    refused(env, "members are not the spec's")


def test_refuses_an_endpoint_of_a_revoked_instance(env):
    env.spec["revoked_instances"] = ["inst-lan"]
    refused(env, "revoked instance")


def test_refuses_a_public_form_that_would_list_nothing(env):
    env.spec["endpoints"] = [e for e in env.spec["endpoints"] if e["id"] == "lan"]
    env.spec["endpoints"][0]["instance_id"] = INSTANCE_ID
    env.spec["endpoints"][0]["instance_key"] = pub("t-cloud")
    refused(env, "public form would list no endpoint")


def test_refuses_a_repeated_json_member_a_float_a_non_object_and_a_missing_or_big_file(env):
    p = env.spec_file
    cfg = EndpointsConfig(str(p), str(env.inst_file), INSTANCE_ID)
    root = F.load_root_key(str(env.root_file))

    def go(text: bytes, match: str):
        p.write_bytes(text)
        with pytest.raises(D.DiscoveryRefused, match=match):
            F.load_discovery(cfg, env.deployment_id, root)

    go(b'{"version": 1, "version": 2}', "repeats a member")
    go(b'{"version": 1.0}', "not an integer")
    go(b'{"version": NaN}', "not an integer")
    go(b"[1]", "not a JSON object")
    go(b"{not json", "not valid JSON")
    go(b"\xff\xfe", "not valid JSON")
    go(b" " * (D.MAX_SPEC_BYTES + 1) + b"{}", "longer than 64 KiB")
    p.unlink()
    with pytest.raises(D.DiscoveryRefused, match="cannot be opened"):
        F.load_discovery(cfg, env.deployment_id, root)
    os.mkdir(p)
    with pytest.raises(D.DiscoveryRefused, match="not a regular file"):
        F.load_discovery(cfg, env.deployment_id, root)


def test_the_instance_key_file_has_the_manager_keys_custody_checks(env):
    os.chmod(env.inst_file, 0o644)
    with pytest.raises(ConfigError, match=r"endpoints\.instance_key_file: the file's mode is wider than 0600"):
        env.load()


# ---- what is signed -----------------------------------------------------------------------------------------------------

def test_both_forms_verify_with_the_root_key_over_the_jcs_text_and_match_the_schema(env):
    disc = env.load()
    for form in ("public", "full"):
        doc = disc.catalogue(form)
        verify(pub("t-root"), doc)
        valid(CATALOGUE_SCHEMA, doc)
        assert doc["form"] == form and len(doc["signature"]) == 86 and "=" not in doc["signature"]
        assert doc["contract"] == D.CONTRACT and doc["version"] == 3 and doc["deployment_id"] == env.deployment_id
        assert doc["root_chain"] == env.spec["root_chain"] and doc["revoked_instances"] == ["inst-gone"]
        assert (doc["issued_at"], doc["expires_at"]) == (T0, T0 + 86400)
    assert disc.catalogue("full") is disc.catalogue("full")  # signed once; the same bytes every time


def test_a_signature_does_not_verify_for_the_other_form_or_a_changed_document(env):
    disc = env.load()
    pubd, full = disc.catalogue("public"), disc.catalogue("full")
    for doc in (pubd, full):
        for change in ({"version": 4}, {"form": "full" if doc["form"] == "public" else "public"},
                       {"endpoints": doc["endpoints"][:1]}):
            with pytest.raises(InvalidSignature):
                verify(pub("t-root"), {**doc, **change})
    assert pubd["signature"] != full["signature"]
    with pytest.raises(InvalidSignature):
        verify(pub("t-cloud"), full)  # not signed by the instance key


def test_the_public_form_drops_pinned_keys_and_address_literals_and_only_those(env):
    disc = env.load()
    full, public = disc.catalogue("full"), disc.catalogue("public")
    assert [e["id"] for e in full["endpoints"]] == ["cloud", "relay", "lan", "lan-name", "short"]
    # lan: pinned and a literal; lan-name: pinned at a name; short: a public CA but an address literal
    assert [e["id"] for e in public["endpoints"]] == ["cloud", "relay"]
    assert all(e["tls"] == {"mode": "public_ca"} for e in public["endpoints"])
    assert json.dumps(public).count("pinned_spki") == 0 and "192.0.2.20" not in json.dumps(public)
    assert "198.51.100.7" not in json.dumps(public)


@pytest.mark.parametrize("host,literal", [("192.0.2.20", True), ("198.51.100.7", True), ("1.2.3", True),
                                          ("reader.example.test", False), ("a1.example.test", False),
                                          ("example.test2", False), ("2001-db8.example.test", False)])
def test_address_literal_detection(host, literal):
    assert D.is_address_literal(host) is literal


def test_a_catalogue_past_its_expiry_is_still_served_as_signed(env):
    env.spec["issued_at"], env.spec["expires_at"] = 1_000, 2_000  # long before now
    disc = env.load()
    doc = disc.catalogue("public")
    assert doc["expires_at"] == 2_000
    verify(pub("t-root"), doc)


def test_only_a_json_object_text_is_signed_by_the_root_for_discovery(env):
    root = F.load_root_key(str(env.root_file))
    for msg in (b"MECON-AUTHSET-v1\x00{}", b"", b"[]", b"x"):
        with pytest.raises(ValueError):
            root.sign_catalogue(msg)
    assert len(root.sign_catalogue(b"{}")) == 64


# ---- identity: the signature and the host allowlist ---------------------------------------------------------------------------

def test_identity_is_signed_by_the_instance_key_and_echoes_nonce_and_host(env):
    disc = env.load()
    doc = disc.identity("nonce-0001_ABC-xyz", "reader.example.test")
    assert doc == {"contract": D.CONTRACT, "deployment_id": env.deployment_id, "instance_id": INSTANCE_ID,
                   "host": "reader.example.test", "nonce": "nonce-0001_ABC-xyz", "authz_age_s": 0,
                   "id_scope": "instance", "catalogue_version": 3, "signature": doc["signature"]}
    verify(pub("t-cloud"), doc)
    valid(IDENTITY_SCHEMA, doc)
    with pytest.raises(InvalidSignature):
        verify(pub("t-root"), doc)
    with pytest.raises(InvalidSignature):
        verify(pub("t-cloud"), {**doc, "host": "relay.example.test"})
    other = disc.identity("nonce-0002", "reader.example.test")
    assert other["signature"] != doc["signature"]  # a fresh signature over a fresh nonce


def test_identity_is_signed_only_for_a_host_this_instance_serves(env):
    disc = env.load()
    assert disc.hosts == {"reader.example.test", "relay.example.test"}  # lower case, the port stripped
    assert disc.identity("nonce-0001", "reader.example.test") is not None
    assert disc.identity("nonce-0001", "relay.example.test") is not None  # a Proxy endpoint of this instance
    for host in ("lan.example.test", "192.0.2.20", "198.51.100.7", "evil.example.test", "example.test",
                 "relay.example.test.evil.example.test", "eader.example.test", "relay.example.test:8443"):
        try:
            assert disc.identity("nonce-0001", host) is None, host
        except ValueError:
            assert ":" in host  # a port is outside the request schema altogether


def test_the_instance_of_another_endpoint_is_not_served_by_this_one(env):
    """Two instances share a Deployment; each signs for its own hosts only (a relay forwarding a challenge to the wrong
    one gets nothing signed)."""
    disc = env.load()
    assert disc.identity("nonce-0001", "lan.example.test") is None
    env.instance_id = "inst-lan"
    os.remove(env.inst_file)
    write_seed_file(str(env.inst_file), seed("t-lan"))
    lan = env.load()
    assert lan.hosts == {"192.0.2.20", "lan.example.test"}
    assert lan.identity("nonce-0001", "reader.example.test") is None
    assert lan.identity("nonce-0001", "192.0.2.20") is not None
    verify(pub("t-lan"), lan.identity("nonce-0001", "lan.example.test"))


def test_identity_refuses_input_outside_the_request_schema(env):
    disc = env.load()
    for nonce, host in (("short", "reader.example.test"), ("n" * 65, "reader.example.test"), ("bad nonce!", "x.example.test"),
                        ("nonce-0001", "Reader.Example.test"), ("nonce-0001", ""), ("nonce-0001", "a b")):
        with pytest.raises(ValueError):
            disc.identity(nonce, host)
    with pytest.raises(ValueError):
        disc.catalogue("partial")


# ---- config and app wiring --------------------------------------------------------------------------------------------------

def toml(tmp_path, extra: str) -> dict:
    import tomllib
    return tomllib.loads(f'config_version = 1\n[storage]\ndata_dir = "{tmp_path / "d"}"\n{extra}')


IDENT = ('[identity]\norigins = ["https://reader.example.org"]\npublic_base_url = "https://reader.example.org/api"\n'
         'token_file = "/t"\nhmac_key_file = "/h"\n')
SIGN = '[signer]\nmanager_key_file = "/m"\ndeployment_id = "' + "ab" * 16 + '"\nauthority_revision = 1\n'
DEP = '[deployment]\nroot_key_file = "/r"\ndeployment_id = "dep_' + "ab" * 16 + '"\n'
ENDP = '[endpoints]\ncatalogue_file = "/c"\ninstance_key_file = "/i"\ninstance_id = "inst-a"\n'


def test_config_parses_endpoints_and_defaults_to_none(tmp_path):
    assert parse(toml(tmp_path, "")).endpoints is None
    cfg = parse(toml(tmp_path, IDENT + SIGN + DEP + ENDP))
    assert cfg.endpoints == EndpointsConfig("/c", "/i", "inst-a")


@pytest.mark.parametrize("extra,match", [
    (IDENT + SIGN + ENDP, r"\[endpoints\] needs \[deployment\]"),
    (SIGN + DEP + ENDP, r"\[endpoints\] needs \[identity\]"),
    (IDENT + SIGN + DEP + ENDP.replace("inst-a", "bad id"), "endpoints.instance_id"),
    (IDENT + SIGN + DEP + ENDP + "origin = 1\n", "unknown config keys in \\[endpoints\\]"),
    (IDENT + SIGN + DEP + '[endpoints]\ncatalogue_file = "/c"\ninstance_id = "a"\n', "endpoints.instance_key_file is missing"),
])
def test_config_refuses_a_bad_endpoints_table(tmp_path, extra, match):
    with pytest.raises(ConfigError, match=match):
        parse(toml(tmp_path, extra))


def app_world(tmp_path, *, spec_edit=None):
    """A core with [endpoints] over the made-up Deployment, started the way the service starts it (build_discovery)."""
    env = Env(tmp_path)
    if spec_edit:
        spec_edit(env)
    ecfg = env.cfg()
    manager = tmp_path / "manager-key"
    jobs_api.generate_key_file(str(manager))
    cfg = make_cfg(tmp_path, identity=identity_cfg(tmp_path),
                   signer=SignerConfig(str(manager), env.deployment_id[4:], 1),
                   deployment=DeploymentConfig(str(env.root_file), env.deployment_id), endpoints=ecfg)
    return env, cfg


def test_build_discovery_is_none_without_endpoints_and_refuses_the_start_otherwise(tmp_path):
    core = Core(make_cfg(tmp_path)).open()
    try:
        assert build_discovery(core) is None
    finally:
        core.close()
    sub = tmp_path / "bad"
    sub.mkdir()
    env, cfg = app_world(sub, spec_edit=lambda e: e.spec.update(version=0))
    core = Core(cfg).open()
    try:
        with pytest.raises(StartRefused, match=r"\[endpoints\] refused: version is not an integer"):
            build_discovery(core)
        os.chmod(env.root_file, 0o644)
        with pytest.raises(StartRefused, match=r"deployment\.root_key_file"):
            build_discovery(core)
    finally:
        core.close()


@pytest.fixture
def served(tmp_path):
    env, cfg = app_world(tmp_path)
    core = Core(cfg).open()
    root_hex = F.load_root_key(str(env.root_file)).public_key
    core.writers[F.MODULE.file].call(lambda c: F.record_deployment(c, env.deployment_id, raw_pub(priv("t-genesis")).hex(),
                                                                   root_hex, T0), timeout=60)
    ident = identity_api.Identity(core, cfg.identity, sweep_s=3600)
    token = pathlib.Path(cfg.identity.token_file).read_text().strip()
    # the app as the service builds it: the authority set and the discovery service both come from the config
    with TestClient(create_app(core, close_on_shutdown=False, identity=ident)) as client:
        disc = client.app.state.discovery
        assert disc is not None and client.app.state.authority is not None
        yield env, client, token, disc
    core.close()


CAT, IDN = "/reader/endpoint-discovery/catalogue", "/reader/endpoint-discovery/identity"


def test_catalogue_route_serves_the_form_asked(served):
    env, client, token, disc = served
    for form in ("public", "full"):
        r = client.post(CAT, json={"form": form}, headers={"Authorization": f"Bearer {token}"})
        assert r.status_code == 200 and r.headers["cache-control"] == "no-store"
        assert r.json() == {"catalogue": disc.catalogue(form)} and r.json()["catalogue"]["form"] == form
        verify(pub("t-root"), r.json()["catalogue"])
        valid(CATALOGUE_SCHEMA, r.json()["catalogue"])
    assert len(client.post(CAT, json={"form": "public"}, headers={"Authorization": f"Bearer {token}"})
               .json()["catalogue"]["endpoints"]) == 2


def test_identity_route_signs_a_served_host_and_echoes_the_nonce(served):
    env, client, token, disc = served
    r = client.post(IDN, json={"nonce": "nonce-0001", "host": "reader.example.test"},
                    headers={"Authorization": f"Bearer {token}"})
    assert r.status_code == 200
    doc = r.json()["identity"]
    assert (doc["nonce"], doc["host"], doc["instance_id"], doc["catalogue_version"]) \
        == ("nonce-0001", "reader.example.test", INSTANCE_ID, 3)
    verify(pub("t-cloud"), doc)
    valid(IDENTITY_SCHEMA, doc)
    # the facade strips the port from Host before it asks: "relay.example.test:8443" arrives as the bare name
    r = client.post(IDN, json={"nonce": "nonce-0002", "host": "relay.example.test"},
                    headers={"Authorization": f"Bearer {token}"})
    assert r.status_code == 200 and r.json()["identity"]["host"] == "relay.example.test"


def test_identity_route_refuses_a_host_this_instance_does_not_serve_with_404_not_found(served):
    env, client, token, disc = served
    for host in ("evil.example.test", "lan.example.test", "192.0.2.20", "example.test"):
        r = client.post(IDN, json={"nonce": "nonce-0001", "host": host}, headers={"Authorization": f"Bearer {token}"})
        assert r.status_code == 404 and r.json() == {"code": "not_found", "retryable": False}, host
        assert "signature" not in r.text


def test_both_routes_need_the_service_token(served):
    env, client, token, disc = served
    for path, body in ((CAT, {"form": "public"}), (IDN, {"nonce": "nonce-0001", "host": "reader.example.test"})):
        for headers in ({}, {"Authorization": "Bearer wrong-token"}, {"Authorization": token}):
            r = client.post(path, json=body, headers=headers)
            assert r.status_code == 401 and r.json() == {"code": "service_unauthorized"}, (path, headers)


@pytest.mark.parametrize("path,body", [
    (CAT, {"form": "partial"}), (CAT, {}), (CAT, {"form": "full", "extra": 1}), (CAT, ["full"]), (CAT, {"form": 1}),
    (IDN, {"nonce": "short", "host": "reader.example.test"}),
    (IDN, {"nonce": "nonce-0001", "host": "Reader.Example.test"}),
    (IDN, {"nonce": "nonce-0001", "host": "reader.example.test:443"}),
    (IDN, {"nonce": "nonce-0001"}), (IDN, {"nonce": "nonce-0001", "host": "reader.example.test", "x": 1}),
    (IDN, {"nonce": 12345678, "host": "reader.example.test"}),
])
def test_routes_refuse_a_body_outside_the_request_schema_with_422(served, path, body):
    env, client, token, disc = served
    r = client.post(path, json=body, headers={"Authorization": f"Bearer {token}"})
    assert r.status_code == 422 and r.json() == {"code": "malformed_request", "retryable": False}
    r = client.post(path, content=b"{not json", headers={"Authorization": f"Bearer {token}"})
    assert r.status_code == 422


def test_without_endpoints_both_routes_answer_401_then_404_not_found_json(tmp_path):
    core = Core(make_cfg(tmp_path)).open()
    ident = identity_api.Identity(core, identity_cfg(tmp_path), sweep_s=3600)
    token = pathlib.Path(ident.cfg.token_file).read_text().strip()
    with TestClient(create_app(core, close_on_shutdown=False, identity=ident)) as client:
        assert client.app.state.discovery is None
        for path, body in ((CAT, {"form": "public"}), (CAT, {"form": "full"}),
                           (IDN, {"nonce": "nonce-0001", "host": "reader.example.test"})):
            for headers in ({}, {"Authorization": "Bearer wrong-token"}):
                r = client.post(path, json=body, headers=headers)
                assert r.status_code == 401 and r.json() == {"code": "service_unauthorized"}
            r = client.post(path, json=body, headers={"Authorization": f"Bearer {token}"})
            assert r.status_code == 404 and r.json() == {"code": "not_found", "retryable": False}
            assert r.headers["content-type"].startswith("application/json") and r.headers["cache-control"] == "no-store"
    core.close()


def test_the_started_service_holds_no_key_in_its_repr_or_state(env):
    disc = env.load()
    text = repr(disc) + repr(disc.hosts)
    assert seed("t-cloud").hex() not in text and seed("t-root").hex() not in text
    assert D.b64u(seed("t-cloud")) not in text
