"""Required V2 members/self-consistency; no provenance, capability or model attestation."""

from __future__ import annotations

import math
import re
from datetime import datetime
from typing import Any, get_args

from .boundary import json_name
from .camps.shared import num
from .camps.validation import EXPECTATION_TOLERANCE, PROBABILITY_TOLERANCE
from .cost import cost_trace_ok_v2
from .errors import ErrorType, Issue


def unit_v2(v: Any) -> bool:
    n = num(v)
    return n is not None and 0 <= n <= 1


def count_v2(v: Any) -> bool:
    n = num(v)
    return n is not None and n == int(n) and 0 <= n <= 2**53 - 1


def binary_margin_v2(p: float) -> float:
    return math.floor(abs(2 * p - 1) * 1e12 + 0.5) / 1e12


def json_v2(v: Any, max_depth: int = 64, ancestors: set[int] | None = None, depth: int = 0) -> bool:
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
    ok = all(json_v2(x, max_depth, seen, depth + 1) for x in (v.values() if isinstance(v, dict) else v))
    seen.remove(id(v))
    return ok


def _answer_ok(a: Any) -> bool:
    if (
        not isinstance(a, dict)
        or not all(
            json_name(k) in a for k in ("kind", "native_value", "selected_option_id", "confidence", "distribution")
        )
        or not isinstance(a.get("confidence"), dict)
    ):
        return False
    c = a["confidence"]
    val = c.get("value")
    source = c.get("source")
    formula = c.get("formula")
    native = c.get(json_name("native_value"))
    if json_name("native_value") not in c or (native is not None and not unit_v2(native)):
        return False
    if "value" not in c or "source" not in c or "formula" not in c:
        return False
    if val is None:
        if source is not None or formula is not None:
            return False
    elif not unit_v2(val) or source not in ("native", "urim_derived"):
        return False
    if source == "native" and (formula != "provider_unspecified" or val != native):
        return False
    value = a.get(json_name("native_value"))
    number = num(value)
    selected = a.get(json_name("selected_option_id"))
    d = a.get("distribution")
    if "distribution" not in a:
        return False
    if a.get("kind") == "binary":
        return (
            number is not None
            and unit_v2(number)
            and d is None
            and selected == ("yes" if number >= 0.5 else "no")
            and val == binary_margin_v2(number)
            and source == "urim_derived"
            and formula == "binary_margin_v1"
            and native is None
        )
    if a.get("kind") not in ("choice", "ordinal") or source == "urim_derived":
        return False
    if a["kind"] == "choice" and (not isinstance(value, str) or value != selected):
        return False
    if a["kind"] == "ordinal" and (number is None or not 0 <= number <= 9):
        return False
    if d is None:
        return val is None and (a["kind"] == "choice" or selected is None)
    if not isinstance(d, list) or not 2 <= len(d) <= (255 if a["kind"] == "choice" else 10):
        return False
    ids = []
    ps = []
    for item in d:
        if (
            not isinstance(item, dict)
            or not isinstance(item.get(json_name("option_id")), str)
            or not item[json_name("option_id")]
            or not unit_v2(item.get("probability"))
        ):
            return False
        ids.append(item[json_name("option_id")])
        ps.append(item["probability"])
    if len(set(ids)) != len(ids) or abs(sum(ps) - 1) > PROBABILITY_TOLERANCE:
        return False
    if a["kind"] == "choice":
        return isinstance(selected, str) and selected in ids
    return (
        number is not None
        and number <= len(ids) - 1
        and abs(number - sum(i * p for i, p in enumerate(ps))) <= EXPECTATION_TOLERANCE
        and selected == ids[ps.index(max(ps))]
    )


def projection_issues_v2(v: Any) -> list[Issue]:
    if not isinstance(v, dict):
        return [Issue("$", "projection must be an object")]
    issues = []

    def need(path: str, ok: bool) -> None:
        if not ok:
            issues.append(Issue(path, "invalid V2 member or inconsistent semantics"))

    os = v.get("outcomes")
    answered = 0
    need("outcomes", isinstance(os, list) and 1 <= len(os) <= 400)
    if isinstance(os, list):
        ids = set()
        for i, o in enumerate(os):
            good = isinstance(o, dict) and isinstance(o.get("id"), str) and bool(o["id"]) and o["id"] not in ids
            need(f"outcomes.{i}.id", good)
            if not isinstance(o, dict):
                continue
            if isinstance(o.get("id"), str):
                ids.add(o["id"])
            if o.get("status") == "answered":
                answered += 1
            okay = (
                (("reason" in o and (o["reason"] is None or isinstance(o["reason"], str))) and "answer" not in o)
                if o.get("status") == "refused"
                else (
                    (
                        o.get("status") == "answered"
                        or (o.get("status") == "abstained" and o.get("reason") == "quality_threshold")
                    )
                    and _answer_ok(o.get("answer"))
                )
            )
            need(f"outcomes.{i}", okay)
    ac = v.get("acceptance")
    expected = (
        "accepted"
        if isinstance(os, list) and answered == len(os)
        else "partial"
        if isinstance(ac, dict) and ac.get("mode") == "partial" and answered > 0
        else "rejected"
    )
    need(
        "acceptance",
        isinstance(ac, dict)
        and isinstance(os, list)
        and bool(os)
        and ac.get("mode") in ("strict", "partial")
        and ac.get("status") == expected,
    )
    m = v.get(json_name("model_identity"))
    need(
        json_name("model_identity"),
        isinstance(m, dict)
        and isinstance(m.get("requested"), str)
        and bool(m["requested"])
        and "returned" in m
        and (m["returned"] is None or isinstance(m["returned"], str))
        and "resolved" in m
        and (m["resolved"] is None or isinstance(m["resolved"], str)),
    )
    u = v.get("usage")
    need(
        "usage",
        isinstance(u, dict)
        and all(
            json_name(k) in u and (u[json_name(k)] is None or count_v2(u[json_name(k)]))
            for k in ("input_tokens", "output_tokens")
        ),
    )
    return issues


_ERROR_TYPES = frozenset(get_args(ErrorType))


def _timestamp_v2(v: Any) -> bool:
    if (
        not isinstance(v, str)
        or re.fullmatch(
            r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,6})?(?:Z|[+-][0-9]{2}:[0-9]{2})", v
        )
        is None
    ):
        return False
    if not v.endswith("Z") and (int(v[-5:-3]) > 23 or int(v[-2:]) > 59):
        return False
    try:
        datetime.fromisoformat(v.replace("Z", "+00:00"))
        return True
    except ValueError:
        return False


def _timing_ok_v2(a: dict[str, Any]) -> bool:
    if "timing" not in a:
        return "cost" not in a
    raw = a["timing"]
    keys = ("allocation_ms", "total_remaining_ms", "effective_timeout_ms", "timeout_scope", "dispatch_started")
    if not isinstance(raw, dict) or not all(json_name(k) in raw for k in keys):
        return False
    t = {k: raw[json_name(k)] for k in keys}
    if type(t["dispatch_started"]) is not bool:
        return False
    allocation, remaining = t["allocation_ms"], t["total_remaining_ms"]
    if (allocation is not None and not (num(allocation) is not None and allocation > 0)) or (
        remaining is not None and not (num(remaining) is not None and remaining >= 0)
    ):
        return False
    effective = remaining if allocation is None else allocation if remaining is None else min(allocation, remaining)
    if t["effective_timeout_ms"] is not None and num(t["effective_timeout_ms"]) is None:
        return False
    if t["effective_timeout_ms"] != effective or t["timeout_scope"] not in (None, "attempt", "total", "transport"):
        return False
    if (a["outcome"] in ("ok", "acceptance_failed") and not t["dispatch_started"]) or (
        a["outcome"] in ("skipped_budget", "skipped_unsupported") and t["dispatch_started"]
    ):
        return False
    if remaining == 0 and t["dispatch_started"]:
        return False
    scope = t["timeout_scope"]
    if scope is not None and a["outcome"] != "timeout":
        return False
    if scope == "attempt" and not (allocation is not None and (remaining is None or allocation < remaining)):
        return False
    if scope == "total" and not (remaining is not None and effective == remaining):
        return False
    if scope == "transport" and not t["dispatch_started"]:
        return False
    if "cost" in a:
        if not cost_trace_ok_v2(a["cost"]):
            return False
        if (a["cost"]["billing"] == "unknown") != t["dispatch_started"]:
            return False
    return True


def _attempt_details_v2(a: dict[str, Any]) -> bool:
    if not _timing_ok_v2(a):
        return False
    p, error, cap = a.get("projection"), a.get("error"), a.get("capability")
    if "projection" in a and projection_issues_v2(p):
        return False
    if "error" in a and (
        not isinstance(error, dict)
        or not isinstance(error.get("message"), str)
        or error.get("type")
        != (
            "invalid_definition"
            if a["outcome"] == "skipped_unsupported"
            else "budget"
            if a["outcome"] == "skipped_budget"
            else a["outcome"]
        )
        or error.get("type") not in _ERROR_TYPES | {"acceptance_failed"}
        or ("tier" in error and error["tier"] != a["tier"])
        or ("status" in error and not (count_v2(error["status"]) and 100 <= error["status"] <= 599))
        or (json_name("request_id") in error and not isinstance(error[json_name("request_id")], str))
        or (
            json_name("retry_after_ms") in error
            and not (num(error[json_name("retry_after_ms")]) is not None and error[json_name("retry_after_ms")] >= 0)
        )
    ):
        return False
    if "capability" in a and (
        not isinstance(cap, dict)
        or not all(isinstance(cap.get(k), str) and cap[k] for k in ("id", "revision", "digest"))
    ):
        return False
    if a["outcome"] == "acceptance_failed" and (not isinstance(p, dict) or p["acceptance"]["status"] != "rejected"):
        return False
    if a["outcome"] == "skipped_unsupported" and (not isinstance(error, dict) or "projection" in a):
        return False
    if "assessments" not in a:
        return True
    if not isinstance(a["assessments"], list) or not isinstance(p, dict):
        return False
    ids = set()
    for r in a["assessments"]:
        if not isinstance(r, dict) or not all(
            k in r for k in (json_name("question_id"), "metric", "cutoff", "value", "passes", "reason")
        ):
            return False
        qid = r[json_name("question_id")]
        if (
            not isinstance(qid, str)
            or qid in ids
            or r["metric"] not in ("native_confidence", "binary_margin_v1")
            or not all(v is None or unit_v2(v) for v in (r["cutoff"], r["value"]))
        ):
            return False
        ids.add(qid)
        o = next((o for o in p["outcomes"] if o["id"] == qid), None)
        if o is None or o["status"] == "refused":
            return False
        c = o["answer"]["confidence"]
        matches = (
            (c["source"] == "native" and c["formula"] == "provider_unspecified")
            if r["metric"] == "native_confidence"
            else (c["source"] == "urim_derived" and c["formula"] == "binary_margin_v1")
        )
        value = c["value"] if matches else None
        passes = r["cutoff"] is None or (value is not None and value >= r["cutoff"])
        reason = (
            "no_cutoff"
            if r["cutoff"] is None
            else "metric_unavailable"
            if value is None
            else "passed"
            if passes
            else "below_cutoff"
        )
        if (
            r["value"] != value
            or type(r["passes"]) is not bool
            or r["passes"] != passes
            or r["reason"] != reason
            or o["status"] != ("answered" if passes else "abstained")
        ):
            return False
    return True


def read_decision_envelope(v: Any) -> tuple[bool, list[Issue]]:
    if not isinstance(v, dict) or not json_v2(v, 128):
        return False, [Issue("$", "envelope must contain bounded acyclic JSON")]
    issues = projection_issues_v2(v)

    def need(path: str, ok: bool) -> None:
        if not ok:
            issues.append(Issue(path, "missing or invalid V2 frame member"))

    need("envelope", v.get("envelope") == "urim/2")
    c = v.get("contract")
    t = v.get("tier")
    u = v.get("usage")
    f = v.get("fallback")
    need("contract", isinstance(c, dict) and isinstance(c.get("id"), str) and isinstance(c.get("hash"), str))
    need(
        "tier",
        isinstance(t, dict)
        and all(isinstance(t.get(k), str) for k in ("id", "provider", "model", "version"))
        and t.get("camp") in ("systemone", "decisions")
        and t.get("role") in ("primary", "fallback")
        and isinstance(t.get(json_name("question_types")), list)
        and all(q in ("noul", "choice", "score") for q in t[json_name("question_types")]),
    )
    need(
        "thresholds",
        isinstance(v.get("thresholds"), dict)
        and all(
            isinstance(c, dict)
            and all(k in c for k in ("value", "source", "passes", "confidence"))
            and (c["value"] is None or unit_v2(c["value"]))
            and (c["confidence"] is None or unit_v2(c["confidence"]))
            and c["source"] in ("lock", "default", "none")
            and type(c["passes"]) is bool
            for c in v["thresholds"].values()
        ),
    )
    need(
        "fallback",
        "fallback" in v
        and (
            f is None
            or (
                isinstance(f, dict)
                and isinstance(f.get("from"), str)
                and isinstance(f.get("reason"), str)
                and f["reason"] in _ERROR_TYPES | {"acceptance_failed", "unsupported"}
                and count_v2(f.get("attempts"))
            )
        ),
    )
    ats = v.get("attempts")
    need(
        "attempts",
        isinstance(ats, list)
        and all(
            isinstance(a, dict)
            and isinstance(a.get("tier"), str)
            and isinstance(a.get("outcome"), str)
            and a["outcome"] in _ERROR_TYPES | {"ok", "skipped_budget", "acceptance_failed", "skipped_unsupported"}
            and num(a.get(json_name("latency_ms"))) is not None
            and a[json_name("latency_ms")] >= 0
            and _attempt_details_v2(a)
            for a in ats
        ),
    )
    if isinstance(ats, list):
        reserved: Any = "0"
        unknown: Any = 0
        scope: Any = None
        for a in ats:
            if isinstance(a, dict) and isinstance(a.get("cost"), dict):
                c = a["cost"]
                key = [c.get(k) for k in ("mode", "currency", "limit", json_name("price_table"))]
                need(
                    "attempts.cost",
                    c.get(json_name("reserved_before")) == reserved
                    and c.get(json_name("unknown_before")) == unknown
                    and (scope is None or scope == key),
                )
                scope = key
                reserved = c.get(json_name("reserved_after"))
                unknown = c.get(json_name("unknown_after"))
    cost = u.get("cost") if isinstance(u, dict) else None
    price = cost.get(json_name("price_table")) if isinstance(cost, dict) else None
    need(
        "usage.cost",
        isinstance(u, dict)
        and "cost" in u
        and (
            cost is None
            or (
                isinstance(cost, dict)
                and num(cost.get("amount")) is not None
                and cost["amount"] >= 0
                and isinstance(cost.get("currency"), str)
                and cost.get("source") in ("provider", "estimated")
                and (
                    json_name("price_table") not in cost
                    or (
                        isinstance(price, dict)
                        and all(isinstance(price.get(json_name(k)), str) for k in ("id", "as_of", "url"))
                    )
                )
            )
        ),
    )
    ids = v.get(json_name("request_ids"))
    need(json_name("request_ids"), isinstance(ids, dict) and all(isinstance(x, str) for x in ids.values()))
    need("at", _timestamp_v2(v.get("at")))
    return not issues, issues
