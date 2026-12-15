"""Pure estimated exposure in one decide call. No billing, refund, private ledger or I/O."""

from __future__ import annotations

import math
import re
from dataclasses import dataclass, fields
from typing import Any

from .boundary import json_name
from .canonical import canonicalize
from .decision_types import CompiledRequest, CostPolicy, CostTrace, DecisionCostEstimate
from .plan import estimate_input_tokens
from .types import ABSENT, PriceEntry, PriceTable, PriceTableRef, WireRequest
from .validation import is_count


def _parts(s: str) -> tuple[int, int]:
    a, _, b = s.partition(".")
    return int(a + b), len(b)


def _decimal(n: int, scale: int) -> str:
    s = str(n).zfill(scale + 1)
    if scale:
        s = s[:-scale] + "." + s[-scale:]
    return s.rstrip("0").rstrip(".") if "." in s else s


def decimal(n: float) -> str:
    mantissa, _, exp = canonicalize(n).lower().partition("e")
    a, _, b = mantissa.partition(".")
    scale = len(b) - int(exp or "0")
    units = int(a + b)
    return _decimal(units * 10 ** (-scale), 0) if scale < 0 else _decimal(units, scale)


def add_decimal(a: str, b: str) -> str:
    x, m = _parts(a)
    y, n = _parts(b)
    s = max(m, n)
    return _decimal(x * 10 ** (s - m) + y * 10 ** (s - n), s)


def over_decimal(a: str, b: str) -> bool:
    x, m = _parts(a)
    y, n = _parts(b)
    s = max(m, n)
    return bool(x * 10 ** (s - m) > y * 10 ** (s - n))


def is_decimal(v: Any) -> bool:
    return isinstance(v, str) and len(v) <= 1024 and re.fullmatch(r"(?:0|[1-9][0-9]*)(?:\.[0-9]*[1-9])?", v) is not None


def _money(v: Any) -> bool:
    return bool(type(v) in (int, float) and math.isfinite(v) and v >= 0)


_COST_FIELDS = frozenset(json_name(f.name) for f in fields(CostPolicy))
_TABLE_FIELDS = frozenset(json_name(f.name) for f in fields(PriceTable))
_ENTRY_FIELDS = frozenset(json_name(f.name) for f in fields(PriceEntry))


def _valid_price_entry(entry: Any) -> bool:
    if not isinstance(entry, dict) or not entry.keys() <= _ENTRY_FIELDS:
        return False
    currency = entry.get("currency")
    source = entry.get("source")
    per_call = json_name("per_call")
    return (
        isinstance(currency, str)
        and bool(currency)
        and (source is None or isinstance(source, str))
        and (per_call not in entry or _money(entry[per_call]))
        and all(
            entry.get(key) is None or _money(entry[key])
            for key in (json_name("per_m_input_tokens"), json_name("per_m_output_tokens"))
        )
    )


def valid_cost_data(cost: Any) -> bool:
    """Check routing prices before conversion can discard an unrecognized rate."""
    if (
        not isinstance(cost, dict)
        or not cost.keys() <= _COST_FIELDS
        or cost.get("mode") not in ("per_attempt_estimate", "total_estimated_exposure")
        or not _money(cost.get(json_name("max_cost")))
        or not isinstance(cost.get("currency"), str)
        or not cost["currency"]
    ):
        return False

    table = cost.get("prices")
    if table is None:
        return True
    return (
        isinstance(table, dict)
        and table.keys() == _TABLE_FIELDS
        and all(isinstance(table[k], str) and table[k] for k in ("id", json_name("as_of"), "url"))
        and isinstance(table["entries"], dict)
        and all(_valid_price_entry(entry) for entry in table["entries"].values())
    )


def estimate_decision_cost(c: CompiledRequest, p: CostPolicy) -> DecisionCostEstimate:
    table = p.prices
    entry = None if table is None else table.entries.get(c.wire.tier_id)
    ref = None if table is None else PriceTableRef(table.id, table.as_of, table.url)
    source = None if entry is None or entry.source is ABSENT else entry.source
    if entry is None:
        return DecisionCostEstimate(None, None, "missing_price", ref, source, None)
    if entry.currency != p.currency:
        return DecisionCostEstimate(None, None, "currency_mismatch", ref, source, None)
    if entry.per_call is not ABSENT:
        return DecisionCostEstimate(decimal(entry.per_call), "per_call", None, ref, source, None)
    rate = entry.per_m_input_tokens
    if rate is ABSENT or rate is None:
        return DecisionCostEstimate(None, None, "unknown_input_price", ref, source, None)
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
    n, scale = _parts(decimal(rate))
    return DecisionCostEstimate(_decimal(n * size, scale + 6), "estimated_pre_call", None, ref, source, size)


@dataclass(frozen=True)
class ExposureState:
    reserved: str = "0"
    unknown: int = 0


def admit_cost(p: CostPolicy, e: DecisionCostEstimate, s: ExposureState) -> bool:
    return e.estimate is None or not over_decimal(
        add_decimal(s.reserved, e.estimate) if p.mode == "total_estimated_exposure" else e.estimate,
        decimal(p.max_cost),
    )


def cost_trace(p: CostPolicy, e: DecisionCostEstimate, s: ExposureState, started: bool) -> CostTrace:
    return CostTrace(
        e.estimate,
        e.source,
        e.reason,
        e.price_table,
        e.price_source,
        e.input_bytes,
        p.mode,
        p.currency,
        decimal(p.max_cost),
        s.reserved,
        add_decimal(s.reserved, e.estimate) if started and e.estimate is not None else s.reserved,
        s.unknown,
        s.unknown + int(started and e.estimate is None),
        "unknown" if started else "not_dispatched",
    )


def cost_trace_ok(v: Any) -> bool:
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
        or not all(is_decimal(r[k]) for k in ("limit", "reserved_before", "reserved_after"))
        or not all(is_count(r[k]) for k in ("unknown_before", "unknown_after"))
        or r["billing"] not in ("unknown", "not_dispatched")
    ):
        return False
    known = r["estimate"] is not None
    started = r["billing"] == "unknown"
    if known:
        if (
            not is_decimal(r["estimate"])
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
        r["input_bytes"] is not None and not is_count(r["input_bytes"])
    ):
        return False
    if (known and table is None) or (r["source"] == "estimated_pre_call" and r["input_bytes"] is None):
        return False
    after = add_decimal(r["reserved_before"], r["estimate"]) if started and known else r["reserved_before"]
    return (
        r["reserved_after"] == after
        and r["unknown_after"] == r["unknown_before"] + int(started and not known)
        and (
            not started
            or not known
            or not over_decimal(after if r["mode"] == "total_estimated_exposure" else r["estimate"], r["limit"])
        )
    )
