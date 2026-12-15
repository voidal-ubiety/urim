"""Shared data policy, independent of runtime client."""

from __future__ import annotations

from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from typing import Any, Literal

from .boundary import from_json, json_name, to_json
from .cost import valid_cost_data
from .decision_definition import ResolvedDefinition
from .decision_types import CapabilityProfile, CostPolicy, DecisionError, MetricCutoff, RoutingSkip, RoutingTrace
from .errors import FAILOVER_TYPES, FallbackValue, Issue, invalid_definition
from .quality import valid_quality
from .request import feature_headers_map, valid_capability
from .types import ABSENT, PriceTable, _Absent
from .validation import is_json_value, is_unit_interval


@dataclass(frozen=True)
class RoutingTarget:
    tier_id: str
    capability: CapabilityProfile | None
    endpoint: str | None = None
    api_version: str | None = None
    feature_headers: Mapping[str, str] = field(default_factory=dict)
    quality: tuple[MetricCutoff, ...] = ()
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
    cost: CostPolicy | _Absent = ABSENT
    selection: RoutingSelection | _Absent = ABSENT

    @classmethod
    def from_json(cls, value: Mapping[str, Any]) -> RoutingPolicy:
        if not isinstance(value, Mapping):
            raise _invalid("Expected a JSON routing policy object")
        return cls._from_data(value)

    @classmethod
    def _from_data(cls, source: object) -> RoutingPolicy:
        # Normalize tuples and typed fields once. A cyclic input can fail before JSON validation.
        try:
            value = to_json(source)
        except RecursionError:
            raise _invalid("Routing policy is cyclic or too deeply nested") from None

        if not isinstance(value, dict) or not is_json_value(value):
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
        for index, target in enumerate(targets):
            if not _valid_target_data(target):
                raise _invalid(f"Invalid routing target at index {index}")
        tier_ids = {t[json_name("tier_id")] for t in targets}
        if len(tier_ids) != len(targets):
            raise _invalid("Duplicate routing target")
        if "selection" in value and not _valid_selection(value["selection"], tier_ids):
            raise _invalid("Invalid routing rules, fallback, or target references")
        if not _valid_options(value):
            raise _invalid("Invalid routing options")

        try:
            return from_json(cls, value)
        except (KeyError, TypeError, AttributeError):
            raise _invalid("Invalid routing policy shape") from None


def _valid_target_data(target: dict[str, Any]) -> bool:
    if not target[json_name("tier_id")] or "capability" not in target:
        return False
    capability = target["capability"]
    if capability is not None and not valid_capability(capability):
        return False
    if target.get("endpoint") is not None and not isinstance(target["endpoint"], str):
        return False
    version = target.get(json_name("api_version"))
    if version is not None and not isinstance(version, str):
        return False
    if feature_headers_map(target.get(json_name("feature_headers"), {})) is None:
        return False
    timeout = target.get(json_name("timeout_ms"), ABSENT)
    if timeout is not ABSENT and (type(timeout) not in (int, float) or timeout <= 0):
        return False

    rules = target.get("quality", [])
    return isinstance(rules, list) and all(
        isinstance(rule, dict)
        and set(rule) == {json_name("question_id"), "metric", "cutoff"}
        and isinstance(rule[json_name("question_id")], str)
        and rule["metric"] in ("binary_margin_v1", "native_confidence")
        and (rule["cutoff"] is None or is_unit_interval(rule["cutoff"]))
        for rule in rules
    )


def _valid_options(data: dict[str, Any]) -> bool:
    # Only an array can opt into fallback. Iterating an object would enable its keys.
    reasons = data.get("on", [])
    return (
        isinstance(reasons, list)
        and all(isinstance(v, str) and (v == "acceptance_failed" or v in FAILOVER_TYPES) for v in reasons)
        and len(set(reasons)) == len(reasons)
        and ("selection" not in data or not reasons)
        and ("cost" not in data or valid_cost_data(data["cost"]))
        and type(data.get(json_name("skip_unsupported"), False)) is bool
        and type(data.get(json_name("capture_raw"), False)) is bool
        and data.get("acceptance", "strict") in ("strict", "partial")
    )


def _matches_definition(definition: ResolvedDefinition, policy: RoutingPolicy) -> bool:
    tiers = {tier.id for tier in definition.tiers}
    return len(policy.targets) == len(tiers) and all(
        isinstance(target.tier_id, str)
        and target.tier_id in tiers
        and valid_quality(definition.questions, target.quality)
        for target in policy.targets
    )


def _snapshot_policy(definition: ResolvedDefinition, policy: RoutingPolicy) -> RoutingPolicy:
    if (
        not isinstance(policy, RoutingPolicy)
        or not isinstance(policy.targets, (tuple, list))
        or not all(isinstance(target, RoutingTarget) for target in policy.targets)
        or not isinstance(policy.cost, (_Absent, CostPolicy))
        or (
            isinstance(policy.cost, CostPolicy)
            and policy.cost.prices is not None
            and not isinstance(policy.cost.prices, PriceTable)
        )
    ):
        raise _invalid("Expected a typed routing policy")

    if not _matches_definition(definition, policy):
        raise _invalid("Invalid routing targets or metric policy")
    return RoutingPolicy._from_data(policy)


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
            or not is_json_value(rule[json_name("at_least")])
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
) -> tuple[RoutingTrace, DecisionError | None]:
    def invalid_context(name: str) -> tuple[RoutingTrace, DecisionError | None]:
        return RoutingTrace(None, None, ()), DecisionError(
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
        if type(value) not in (int, float) or not is_json_value(value):
            return invalid_context(rule.field)
        if matched is None and value >= rule.at_least:
            matched = rule
    primary = selection.otherwise if matched is None else matched.tier_id
    rule_id = None if matched is None else matched.id
    candidates = dict.fromkeys((primary, selection.otherwise) if skip_unsupported else (primary,))
    skipped: list[RoutingSkip] = []
    for tier_id in candidates:
        if eligible(tier_id):
            return RoutingTrace(rule_id, tier_id, tuple(skipped)), None
        skipped.append(RoutingSkip(tier_id, "unsupported"))
    return RoutingTrace(rule_id, None, tuple(skipped)), DecisionError(
        "invalid_definition", "no eligible initial routing target"
    )
