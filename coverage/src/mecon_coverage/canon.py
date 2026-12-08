"""Canonical forms the contract fixes (contracts/coverage-ingestion/v1).

- ``js_number``: a number as ECMAScript writes it. JSON has one number type, so ``5.0`` and ``5`` are the same
  value and both are written ``5``; this is the form of every answer body and of the RFC 8785 digest.
- ``canonical``: RFC 8785 (JCS) text: object keys in UTF-16 code unit order, no white space, numbers as above.
- ``digest``: SHA-256 of a record's canonical text, lower-case hex (section 7.3, ``fed-conflict``).
- ``fixed6``: a coordinate as the derived identifier sees it (section 5.2): the exact decimal value of the binary
  double rounded to six decimals, a tie going to the even digit, and a value that rounds to zero written
  ``0.000000``. Python's ``%`` formatting rounds the exact binary value correctly, which is that rule.
"""
from __future__ import annotations

import hashlib
import json
import math
from typing import Any


def is_number(v: Any) -> bool:
    """A JSON number (not a boolean), finite."""
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)


def is_integer(v: Any) -> bool:
    """ECMAScript ``Number.isInteger``: a finite number with no fraction, whether it was written ``5`` or ``5.0``."""
    if isinstance(v, bool):
        return False
    if isinstance(v, int):
        return True
    return isinstance(v, float) and math.isfinite(v) and v.is_integer()


def normalize(v: Any) -> Any:
    """The value a JSON reader that has one number type holds: an integral float becomes an int, recursively."""
    if isinstance(v, float) and v.is_integer() and abs(v) < 1e21:
        return int(v)
    if isinstance(v, dict):
        return {k: normalize(x) for k, x in v.items()}
    if isinstance(v, list):
        return [normalize(x) for x in v]
    return v


def js_number(v: int | float) -> str:
    """ECMAScript Number::toString for a finite number (the shortest round-trip digits, its exponent rules)."""
    if isinstance(v, bool) or not is_number(v):
        raise ValueError(f"not a finite number: {v!r}")
    if v == 0:
        return "0"
    if isinstance(v, int) and abs(v) < 10**21:
        return str(v)
    x = float(v)
    sign = "-" if x < 0 else ""
    r = repr(abs(x))  # shortest round-trip digits, as ECMAScript requires
    mant, _, exp = r.partition("e")
    e = int(exp) if exp else 0
    if "." in mant:
        ip, fp = mant.split(".")
    else:
        ip, fp = mant, ""
    digits = (ip + fp).lstrip("0")
    lead_zeros = len(ip + fp) - len((ip + fp).lstrip("0"))
    point = len(ip) + e - lead_zeros  # the decimal point sits after this many of `digits`
    digits = digits.rstrip("0") or "0"
    k, n = len(digits), point
    if k <= n <= 21:
        return sign + digits + "0" * (n - k)
    if 0 < n <= 21:
        return sign + digits[:n] + "." + digits[n:]
    if -6 < n <= 0:
        return sign + "0." + "0" * (-n) + digits
    e1 = n - 1
    es = f"e{'+' if e1 >= 0 else '-'}{abs(e1)}"
    return sign + (digits if k == 1 else digits[0] + "." + digits[1:]) + es


def _key(s: str) -> list[int]:
    b = s.encode("utf-16-be")
    return [int.from_bytes(b[i:i + 2], "big") for i in range(0, len(b), 2)]


def canonical(v: Any) -> str:
    """RFC 8785 text of a JSON value."""
    if v is None:
        return "null"
    if v is True:
        return "true"
    if v is False:
        return "false"
    if isinstance(v, (int, float)):
        return js_number(v)
    if isinstance(v, str):
        return json.dumps(v, ensure_ascii=False)
    if isinstance(v, list):
        return "[" + ",".join(canonical(x) for x in v) + "]"
    if isinstance(v, dict):
        return "{" + ",".join(json.dumps(k, ensure_ascii=False) + ":" + canonical(v[k]) for k in sorted(v, key=_key)) + "}"
    raise TypeError(f"not a JSON value: {type(v).__name__}")


def dumps(v: Any) -> str:
    """Compact JSON in the key order given, numbers as ECMAScript writes them (an answer body)."""
    if isinstance(v, dict):
        return "{" + ",".join(json.dumps(k, ensure_ascii=False) + ":" + dumps(x) for k, x in v.items()) + "}"
    if isinstance(v, list):
        return "[" + ",".join(dumps(x) for x in v) + "]"
    return canonical(v)


def digest(record: dict) -> str:
    return hashlib.sha256(canonical(record).encode("utf-8")).hexdigest()


def fixed6(x: float) -> str:
    s = "%.6f" % float(x)
    return "0.000000" if s == "-0.000000" else s
