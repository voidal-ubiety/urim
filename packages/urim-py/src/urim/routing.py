"""Shared data policy, independent of runtime client."""

from __future__ import annotations

import math
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from typing import Any, Literal

from .boundary import from_json, json_name, to_json
from .cost import valid_cost_policy_v2
from .decision_definition import DefinitionV2
from .decision_types import CapabilityProfile, CostPolicyV2, ErrorV2, MetricCutoffV2, RoutingSkipV2, RoutingTraceV2
from .envelope_reader import json_v2
from .errors import FAILOVER_TYPES, FallbackValue, Issue, invalid_definition
from .quality import valid_quality_v2
from .types import ABSENT, _Absent


@dataclass(frozen=True)
class RoutingTarget:
    tier_id: str
    capability: CapabilityProfile | None
    endpoint: str | None = None
    api_version: str | None = None
    feature_headers: Mapping[str, str] = field(default_factory=dict)
    quality: tuple[MetricCutoffV2, ...] = ()
    timeout_ms: float | _Absent = ABSENT


@dataclass(frozen=True, kw_only=True)
class RoutingRule:
    id: str
    field: str
    at_least: float
    tier_id: str


@dataclass(frozen=True, kw_only=True)
class RoutingFallback:
    reason: FallbackValue
    tier_id: str


@dataclass(frozen=True, kw_only=True)
class RoutingSelection:
    rules: tuple[RoutingRule, ...]
    otherwise: str
    on_failure: tuple[RoutingFallback, ...]


@dataclass(frozen=True)
class RoutingPolicy:
    targets: tuple[RoutingTarget, ...]
    on: tuple[FallbackValue, ...] = ()
    skip_unsupported: bool = False
    acceptance: Literal["strict", "partial"] = "strict"
    capture_raw: bool = False
    cost: CostPolicyV2 | _Absent = ABSENT
    selection: RoutingSelection | _Absent = ABSENT

    @classmethod
    def from_json(cls, value: Mapping[str, Any]) -> RoutingPolicy:
        if not isinstance(value, Mapping) or not json_v2(to_json(value)):
            raise _invalid("Expected a JSON routing policy object")
        if set(value) - {
            json_name(k)
            for k in ("targets", "on", "skip_unsupported", "acceptance", "capture_raw", "cost", "selection")
        }:
            raise _invalid("Unknown routing policy field")
        targets = value.get("targets")
        target_keys = {
            json_name(k)
            for k in ("tier_id", "capability", "endpoint", "api_version", "feature_headers", "quality", "timeout_ms")
        }
        if not isinstance(targets, (tuple, list)) or any(
            not isinstance(t, Mapping) or not isinstance(t.get(json_name("tier_id")), str) or set(t) - target_keys
            for t in targets
        ):
            raise _invalid("Expected scoped routing targets")
        tier_ids = {t[json_name("tier_id")] for t in targets}
        if len(tier_ids) != len(targets):
            raise _invalid("Duplicate routing target")
        if "selection" in value and not _valid_selection(value["selection"], tier_ids):
            raise _invalid("Invalid routing rules, fallback, or target references")
        try:
            return from_json(cls, value)
        except (KeyError, TypeError, AttributeError):
            raise _invalid("Invalid routing policy shape") from None


def _valid_policy(d: DefinitionV2, p: RoutingPolicy) -> bool:
    return (
        isinstance(p, RoutingPolicy)
        and isinstance(p.targets, (list, tuple))
        and len(p.targets) == len(d.tiers)
        and all(isinstance(t, RoutingTarget) for t in p.targets)
        and len({t.tier_id for t in p.targets}) == len(p.targets)
        and all(
            any(t.tier_id == tier.id for tier in d.tiers)
            and valid_quality_v2(d.questions, t.quality)
            and (
                isinstance(t.timeout_ms, _Absent)
                or (type(t.timeout_ms) in (int, float) and math.isfinite(t.timeout_ms) and t.timeout_ms > 0)
            )
            for t in p.targets
        )
        and isinstance(p.on, (list, tuple))
        and len(set(p.on)) == len(p.on)
        and all(isinstance(v, str) and (v == "acceptance_failed" or v in FAILOVER_TYPES) for v in p.on)
        and (
            isinstance(p.selection, _Absent)
            or (not p.on and _valid_selection(to_json(p.selection), {t.id for t in d.tiers}))
        )
        and (isinstance(p.cost, _Absent) or valid_cost_policy_v2(p.cost))
        and type(p.skip_unsupported) is bool
        and type(p.capture_raw) is bool
        and p.acceptance in ("strict", "partial")
        and json_v2(to_json(p))
    )


def _invalid(message: str) -> Exception:
    return invalid_definition([Issue("routing", message)])


def _valid_selection(value: Any, tiers: set[str]) -> bool:
    if (
        not isinstance(value, Mapping)
        or set(value) != {"rules", "otherwise", json_name("on_failure")}
        or not isinstance(value["otherwise"], str)
        or value["otherwise"] not in tiers
        or not isinstance(value["rules"], (list, tuple))
        or not isinstance(value[json_name("on_failure")], (list, tuple))
    ):
        return False
    ids: set[str] = set()
    fields: set[str] = set()
    for rule in value["rules"]:
        field_name = rule.get("field") if isinstance(rule, Mapping) else None
        if (
            not isinstance(rule, Mapping)
            or set(rule) != {json_name(k) for k in ("id", "field", "at_least", "tier_id")}
            or not isinstance(rule["id"], str)
            or not rule["id"].strip()
            or rule["id"] in ids
            or not isinstance(field_name, str)
            or not all(part and part == part.strip() for part in field_name.split("."))
            or type(rule[json_name("at_least")]) not in (int, float)
            or not json_v2(rule[json_name("at_least")])
            or not isinstance(rule[json_name("tier_id")], str)
            or rule[json_name("tier_id")] not in tiers
        ):
            return False
        ids.add(rule["id"])
        fields.add(field_name)
    for name in fields:
        parts = name.split(".")
        if any(".".join(parts[:i]) in fields for i in range(1, len(parts))):
            return False
    reasons = set()
    for step in value[json_name("on_failure")]:
        if (
            not isinstance(step, Mapping)
            or set(step) != {"reason", json_name("tier_id")}
            or not isinstance(step["reason"], str)
            or (step["reason"] not in FAILOVER_TYPES and step["reason"] != "acceptance_failed")
            or step["reason"] in reasons
            or not isinstance(step[json_name("tier_id")], str)
            or step[json_name("tier_id")] not in tiers
        ):
            return False
        reasons.add(step["reason"])
    return True


def choose_route(
    selection: RoutingSelection, context: Mapping[str, Any], eligible: Callable[[str], bool], skip_unsupported: bool
) -> tuple[RoutingTraceV2, ErrorV2 | None]:
    def invalid_context(name: str) -> tuple[RoutingTraceV2, ErrorV2 | None]:
        return RoutingTraceV2(None, None, ()), ErrorV2(
            "invalid_input", f'routing_context field "{name}" must be numeric'
        )

    matched: RoutingRule | None = None
    for rule in selection.rules:
        value: Any = context
        for name in rule.field.split("."):
            if isinstance(value, _Absent):
                break
            if not isinstance(value, Mapping):
                return invalid_context(rule.field)
            value = value.get(name, ABSENT)
        if isinstance(value, _Absent):
            continue
        if type(value) not in (int, float) or not json_v2(value):
            return invalid_context(rule.field)
        if matched is None and value >= rule.at_least:
            matched = rule
    primary = selection.otherwise if matched is None else matched.tier_id
    rule_id = None if matched is None else matched.id
    candidates = dict.fromkeys((primary, selection.otherwise) if skip_unsupported else (primary,))
    skipped: list[RoutingSkipV2] = []
    for tier_id in candidates:
        if eligible(tier_id):
            return RoutingTraceV2(rule_id, tier_id, tuple(skipped)), None
        skipped.append(RoutingSkipV2(tier_id, "unsupported"))
    return RoutingTraceV2(rule_id, None, tuple(skipped)), ErrorV2(
        "invalid_definition", "no eligible initial routing target"
    )
