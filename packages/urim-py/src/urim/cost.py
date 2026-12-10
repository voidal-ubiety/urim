"""Pure estimated exposure in one decide call. No billing, refund, private ledger or I/O."""

from __future__ import annotations

import math
import re
from dataclasses import dataclass
from typing import Any

from .boundary import json_name, to_json
from .canonical import canonicalize
from .decision_types import CompiledRequestV2, CostEstimateV2, CostPolicyV2, CostTraceV2
from .plan import estimate_input_tokens
from .types import ABSENT, PriceTable, PriceTableRef, WireRequest


def _parts(s: str) -> tuple[int, int]:
    a, _, b = s.partition(".")
    return int(a + b), len(b)


def _decimal(n: int, scale: int) -> str:
    s = str(n).zfill(scale + 1)
    if scale:
        s = s[:-scale] + "." + s[-scale:]
    return s.rstrip("0").rstrip(".") if "." in s else s


def decimal_v2(n: float) -> str:
    mantissa, _, exp = canonicalize(n).lower().partition("e")
    a, _, b = mantissa.partition(".")
    scale = len(b) - int(exp or "0")
    units = int(a + b)
    return _decimal(units * 10 ** (-scale), 0) if scale < 0 else _decimal(units, scale)


def add_decimal_v2(a: str, b: str) -> str:
    x, m = _parts(a)
    y, n = _parts(b)
    s = max(m, n)
    return _decimal(x * 10 ** (s - m) + y * 10 ** (s - n), s)


def over_decimal_v2(a: str, b: str) -> bool:
    x, m = _parts(a)
    y, n = _parts(b)
    s = max(m, n)
    return bool(x * 10 ** (s - m) > y * 10 ** (s - n))


def is_decimal_v2(v: Any) -> bool:
    return isinstance(v, str) and len(v) <= 1024 and re.fullmatch(r"(?:0|[1-9][0-9]*)(?:\.[0-9]*[1-9])?", v) is not None


def _money(v: Any) -> bool:
    return bool(type(v) in (int, float) and math.isfinite(v) and v >= 0)


def _count(v: Any) -> bool:
    return bool(type(v) in (int, float) and math.isfinite(v) and v >= 0 and v <= 2**53 - 1 and int(v) == v)


def valid_cost_policy_v2(p: Any) -> bool:
    if (
        not isinstance(p, CostPolicyV2)
        or p.mode not in ("per_attempt_estimate", "total_estimated_exposure")
        or not _money(p.max_cost)
        or not isinstance(p.currency, str)
        or not p.currency
    ):
        return False
    if p.prices is None:
        return True
    if not isinstance(p.prices, PriceTable):
        return False
    t = to_json(p.prices)
    return (
        all(isinstance(t.get(k), str) and t[k] for k in ("id", json_name("as_of"), "url"))
        and isinstance(t.get("entries"), dict)
        and all(
            isinstance(e, dict)
            and isinstance(e.get("currency"), str)
            and bool(e["currency"])
            and all(
                k
                in (
                    "currency",
                    json_name("per_call"),
                    json_name("per_m_input_tokens"),
                    json_name("per_m_output_tokens"),
                    "source",
                )
                for k in e
            )
            and (json_name("per_call") not in e or _money(e[json_name("per_call")]))
            and all(
                k not in e or e[k] is None or _money(e[k])
                for k in (json_name("per_m_input_tokens"), json_name("per_m_output_tokens"))
            )
            and ("source" not in e or e["source"] is None or isinstance(e["source"], str))
            for e in t["entries"].values()
        )
    )


def estimate_cost_v2(c: CompiledRequestV2, p: CostPolicyV2) -> CostEstimateV2:
    table = p.prices
    entry = None if table is None else table.entries.get(c.wire.tier_id)
    ref = None if table is None else PriceTableRef(table.id, table.as_of, table.url)
    source = None if entry is None or entry.source is ABSENT else entry.source
    if entry is None:
        return CostEstimateV2(None, None, "missing_price", ref, source, None)
    if entry.currency != p.currency:
        return CostEstimateV2(None, None, "currency_mismatch", ref, source, None)
    if entry.per_call is not ABSENT:
        return CostEstimateV2(decimal_v2(entry.per_call), "per_call", None, ref, source, None)
    rate = entry.per_m_input_tokens
    if rate is ABSENT or rate is None:
        return CostEstimateV2(None, None, "unknown_input_price", ref, source, None)
    w = c.wire
    size = estimate_input_tokens(
        WireRequest(
            tier_id=w.tier_id,
            camp=w.camp,
            path=w.path,
            url=w.url,
            body=w.body,
        )
    )
    n, scale = _parts(decimal_v2(rate))
    return CostEstimateV2(_decimal(n * size, scale + 6), "estimated_pre_call", None, ref, source, size)


@dataclass(frozen=True)
class ExposureStateV2:
    reserved: str = "0"
    unknown: int = 0


def admit_cost_v2(p: CostPolicyV2, e: CostEstimateV2, s: ExposureStateV2) -> bool:
    return e.estimate is None or not over_decimal_v2(
        add_decimal_v2(s.reserved, e.estimate) if p.mode == "total_estimated_exposure" else e.estimate,
        decimal_v2(p.max_cost),
    )


def cost_trace_v2(p: CostPolicyV2, e: CostEstimateV2, s: ExposureStateV2, started: bool) -> CostTraceV2:
    return CostTraceV2(
        e.estimate,
        e.source,
        e.reason,
        e.price_table,
        e.price_source,
        e.input_bytes,
        p.mode,
        p.currency,
        decimal_v2(p.max_cost),
        s.reserved,
        add_decimal_v2(s.reserved, e.estimate) if started and e.estimate is not None else s.reserved,
        s.unknown,
        s.unknown + int(started and e.estimate is None),
        "unknown" if started else "not_dispatched",
    )


def cost_trace_ok_v2(v: Any) -> bool:
    names = [
        "mode",
        "currency",
        "limit",
        "estimate",
        "source",
        "reason",
        "price_table",
        "price_source",
        "input_bytes",
        "reserved_before",
        "reserved_after",
        "unknown_before",
        "unknown_after",
        "billing",
    ]
    if not isinstance(v, dict) or not all(json_name(k) in v for k in names):
        return False
    r = {k: v[json_name(k)] for k in names}
    if (
        r["mode"] not in ("per_attempt_estimate", "total_estimated_exposure")
        or not isinstance(r["currency"], str)
        or not r["currency"]
        or not all(is_decimal_v2(r[k]) for k in ("limit", "reserved_before", "reserved_after"))
        or not all(_count(r[k]) for k in ("unknown_before", "unknown_after"))
        or r["billing"] not in ("unknown", "not_dispatched")
    ):
        return False
    known = r["estimate"] is not None
    started = r["billing"] == "unknown"
    if known:
        if (
            not is_decimal_v2(r["estimate"])
            or r["source"] not in ("per_call", "estimated_pre_call")
            or r["reason"] is not None
        ):
            return False
    elif r["source"] is not None or r["reason"] not in ("missing_price", "currency_mismatch", "unknown_input_price"):
        return False
    table = r["price_table"]
    if table is not None and (
        not isinstance(table, dict)
        or not all(isinstance(table.get(k), str) and table[k] for k in ("id", json_name("as_of"), "url"))
    ):
        return False
    if (r["price_source"] is not None and not isinstance(r["price_source"], str)) or (
        r["input_bytes"] is not None and not _count(r["input_bytes"])
    ):
        return False
    if (known and table is None) or (r["source"] == "estimated_pre_call" and r["input_bytes"] is None):
        return False
    after = add_decimal_v2(r["reserved_before"], r["estimate"]) if started and known else r["reserved_before"]
    return (
        r["reserved_after"] == after
        and r["unknown_after"] == r["unknown_before"] + int(started and not known)
        and (
            not started
            or not known
            or not over_decimal_v2(after if r["mode"] == "total_estimated_exposure" else r["estimate"], r["limit"])
        )
    )
