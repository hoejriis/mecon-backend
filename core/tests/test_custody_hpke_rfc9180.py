"""The core's HPKE (``custody.hpke``) against the official vectors of RFC 9180, Appendix A.2.1: base mode (0),
DHKEM(X25519, HKDF-SHA256) (0x0020), HKDF-SHA256 (0x0001), ChaCha20Poly1305 (0x0003).

Every value below is copied from the RFC text (rfc9180.txt, "A.2.1.  Base Setup Information" and "A.2.1.1.
Encryptions"); none is made up or computed here. The key-schedule inputs the core does not return (the context, the
secret and the exporter secret) are rebuilt with the core's own labeled extract and expand."""
from __future__ import annotations

import pytest
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey, X25519PublicKey
from cryptography.hazmat.primitives.ciphers.aead import ChaCha20Poly1305

from mecon_core.custody import hpke

INFO = bytes.fromhex("4f6465206f6e2061204772656369616e2055726e")
SK_EM = bytes.fromhex("f4ec9b33b792c372c1d2c2063507b684ef925b8c75a42dbcbf57d63ccd381600")
PK_EM = bytes.fromhex("1afa08d3dec047a643885163f1180476fa7ddb54c6a8029ea33f95796bf2ac4a")
SK_RM = bytes.fromhex("8057991eef8f1f1af18f4a9491d16a1ce333f695d4db8e38da75975c4478e0fb")
PK_RM = bytes.fromhex("4310ee97d88cc1f088a5576c77ab0cf5c3ac797f3d95139c6c84b5429c59662a")
ENC = bytes.fromhex("1afa08d3dec047a643885163f1180476fa7ddb54c6a8029ea33f95796bf2ac4a")
SHARED_SECRET = bytes.fromhex("0bbe78490412b4bbea4812666f7916932b828bba79942424abb65244930d69a7")
CONTEXT = bytes.fromhex("00431df6cd95e11ff49d7013563baf7f11588c75a6611ee2a4404a49306ae4cfc5b69c5718a60cc5876c358d3f7f"
                        "c31ddb598503f67be58ea1e798c0bb19eb9796")
SECRET = bytes.fromhex("5b9cd775e64b437a2335cf499361b2e0d5e444d5cb41a8a53336d8fe402282c6")
KEY = bytes.fromhex("ad2744de8e17f4ebba575b3f5f5a8fa1f69c2a07f6e7500bc60ca6e3e3ec1c91")
BASE_NONCE = bytes.fromhex("5c4d98150661b848853b547f")
EXPORTER_SECRET = bytes.fromhex("a3b010d4994890e2c6968a36f64470d3c824c8f5029942feb11e7a74b2921922")
PT = bytes.fromhex("4265617574792069732074727574682c20747275746820626561757479")

# (sequence number, aad, nonce, ct)
ENCRYPTIONS = [
    (0, "436f756e742d30", "5c4d98150661b848853b547f",
     "1c5250d8034ec2b784ba2cfd69dbdb8af406cfe3ff938e131f0def8c8b60b4db21993c62ce81883d2dd1b51a28"),
    (1, "436f756e742d31", "5c4d98150661b848853b547e",
     "6b53c051e4199c518de79594e1c4ab18b96f081549d45ce015be002090bb119e85285337cc95ba5f59992dc98c"),
    (2, "436f756e742d32", "5c4d98150661b848853b547d",
     "71146bd6795ccc9c49ce25dda112a48f202ad220559502cef1f34271e0cb4b02b4f10ecac6f48c32f878fae86b"),
    (4, "436f756e742d34", "5c4d98150661b848853b547b",
     "63357a2aa291f5a4e5f27db6baa2af8cf77427c7c1a909e0b37214dd47db122bb153495ff0b02e9e54a50dbe16"),
    (255, "436f756e742d323535", "5c4d98150661b848853b5480",
     "18ab939d63ddec9f6ac2b60d61d36a7375d2070c9b683861110757062c52b8880a5f6b3936da9cd6c23ef2a95c"),
    (256, "436f756e742d323536", "5c4d98150661b848853b557f",
     "7a4a13e9ef23978e2c520fd4d2e757514ae160cd0cd05e556ef692370ca53076214c0c40d4c728d6ed9e727a5b"),
]


def test_the_vector_keys_are_a_pair():
    assert X25519PrivateKey.from_private_bytes(SK_EM).public_key().public_bytes_raw() == PK_EM == ENC
    assert X25519PrivateKey.from_private_bytes(SK_RM).public_key().public_bytes_raw() == PK_RM


def test_the_kem_shared_secret_is_the_rfc_s_from_either_side():
    dh = X25519PrivateKey.from_private_bytes(SK_EM).exchange(X25519PublicKey.from_public_bytes(PK_RM))
    assert hpke._shared_secret(dh, ENC, PK_RM) == SHARED_SECRET
    dh = X25519PrivateKey.from_private_bytes(SK_RM).exchange(X25519PublicKey.from_public_bytes(ENC))
    assert hpke._shared_secret(dh, ENC, PK_RM) == SHARED_SECRET


def test_the_key_schedule_gives_the_rfc_s_context_secret_key_base_nonce_and_exporter_secret():
    assert hpke._key_and_nonce(SHARED_SECRET, INFO) == (KEY, BASE_NONCE)
    psk_id_hash = hpke._labeled_extract(hpke.HPKE_SUITE, b"", b"psk_id_hash", b"")
    info_hash = hpke._labeled_extract(hpke.HPKE_SUITE, b"", b"info_hash", INFO)
    context = b"\x00" + psk_id_hash + info_hash
    assert context == CONTEXT
    secret = hpke._labeled_extract(hpke.HPKE_SUITE, SHARED_SECRET, b"secret", b"")
    assert secret == SECRET
    assert hpke._labeled_expand(hpke.HPKE_SUITE, secret, b"exp", context, hpke.NH) == EXPORTER_SECRET


def test_the_core_seals_to_the_rfc_s_enc_and_first_ciphertext():
    _, aad, nonce, ct = ENCRYPTIONS[0]
    enc, sealed = hpke.seal(PK_RM, INFO, PT, ephemeral=X25519PrivateKey.from_private_bytes(SK_EM),
                            aad=bytes.fromhex(aad))
    assert enc == ENC and sealed == bytes.fromhex(ct)


def test_the_core_opens_the_rfc_s_first_ciphertext_and_refuses_it_with_a_wrong_aad_or_info():
    _, aad, nonce, ct = ENCRYPTIONS[0]
    assert hpke.open_x25519(SK_RM, ENC, bytes.fromhex(ct), INFO, bytes.fromhex(aad)) == PT
    with pytest.raises(hpke.SealFailed):
        hpke.open_x25519(SK_RM, ENC, bytes.fromhex(ct), INFO, b"Count-1")
    with pytest.raises(hpke.SealFailed):
        hpke.open_x25519(SK_RM, ENC, bytes.fromhex(ct), INFO + b"x", bytes.fromhex(aad))


@pytest.mark.parametrize("seq,aad,nonce,ct", ENCRYPTIONS)
def test_every_rfc_encryption_opens_with_the_cores_key_and_its_sequence_nonce(seq, aad, nonce, ct):
    key, base_nonce = hpke._key_and_nonce(SHARED_SECRET, INFO)
    computed = (int.from_bytes(base_nonce, "big") ^ seq).to_bytes(12, "big")
    assert computed == bytes.fromhex(nonce)
    assert ChaCha20Poly1305(key).decrypt(computed, bytes.fromhex(ct), bytes.fromhex(aad)) == PT
