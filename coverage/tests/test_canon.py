"""The canonical forms: six-decimal coordinates (ties to even, found exactly), ECMAScript number text, RFC 8785."""
import pytest

from mecon_coverage.canon import canonical, digest, dumps, fixed6, is_integer, js_number, normalize


@pytest.mark.parametrize("x, want", [
    (2 ** -7, "0.007812"),          # 0.0078125, a tie: to the even digit
    (3 * 2 ** -7, "0.023438"),      # 0.0234375, a tie: 7 is odd, so up
    (-2 ** -7, "-0.007812"),
    (1 + 2 ** -7, "1.007812"),
    (2 ** -8, "0.003906"),          # 0.00390625: not a tie
    (5e-7, "0.000000"),             # the binary value is just under one half
    (-1e-7, "0.000000"),            # rounds to zero: no sign
    (-0.0, "0.000000"),
    (11.1, "11.100000"),
    (179.9999995, "180.000000"),
    (-180, "-180.000000"),
])
def test_fixed6(x, want):
    assert fixed6(x) == want


@pytest.mark.parametrize("v, want", [
    (5, "5"), (5.0, "5"), (-0.0, "0"), (0.1, "0.1"), (11.10001, "11.10001"), (1e21, "1e+21"), (1e-7, "1e-7"),
    (123456789012345680000.0, "123456789012345680000"), (1.5e-6, "0.0000015"), (-2.5, "-2.5"), (1e300, "1e+300"),
])
def test_js_number(v, want):
    assert js_number(v) == want


def test_numbers_as_json_readers_hold_them():
    assert is_integer(5.0) and is_integer(5) and not is_integer(True) and not is_integer(5.5)
    assert normalize({"a": [5.0, 1.5]}) == {"a": [5, 1.5]} and type(normalize(5.0)) is int


def test_canonical_orders_keys_by_utf16_and_writes_compact_text():
    v = {"b": 1, "a": [True, None, 2.0], "\U0001F600": "x", "￿": "y", "é": "z"}
    assert canonical(v) == '{"a":[true,null,2],"b":1,"é":"z","\U0001F600":"x","￿":"y"}'
    assert dumps({"b": 1, "a": 2.0}) == '{"b":1,"a":2}'
    assert digest({"a": 1, "b": 2}) == digest({"b": 2, "a": 1.0})
