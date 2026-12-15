"""JSON and numeric constraints shared by requests, policies and retained records."""

import math
from typing import Any

from .camps.shared import num


def is_unit_interval(v: Any) -> bool:
    n = num(v)
    return n is not None and 0 <= n <= 1


def is_count(v: Any) -> bool:
    n = num(v)
    return n is not None and n == int(n) and 0 <= n <= 2**53 - 1


def binary_margin(p: float) -> float:
    return math.floor(abs(2 * p - 1) * 1e12 + 0.5) / 1e12


def is_json_value(v: Any, max_depth: int = 64, ancestors: set[int] | None = None, depth: int = 0) -> bool:
    if depth > max_depth:
        return False
    if v is None or isinstance(v, (str, bool)):
        return True
    if type(v) in (int, float):
        return num(v) is not None
    if type(v) not in (dict, list):
        return False
    seen = set() if ancestors is None else ancestors
    if id(v) in seen:
        return False
    if isinstance(v, dict) and any(not isinstance(k, str) for k in v):
        return False
    seen.add(id(v))
    ok = all(is_json_value(x, max_depth, seen, depth + 1) for x in (v.values() if isinstance(v, dict) else v))
    seen.remove(id(v))
    return ok
