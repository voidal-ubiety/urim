"""Paired report analysis over saved observations."""

from __future__ import annotations

import json
import math
from collections import Counter
from collections.abc import Mapping, Sequence
from typing import Any, NamedTuple, TypedDict

from .cost import decimal
from .question import Choice, Noul, Question


def option_ids(question: Question) -> set[str]:
    if isinstance(question, Noul):
        return {"yes", "no"}
    return {option.id for option in (question.options if isinstance(question, Choice) else question.levels)}


def action_grader(text: str | None, question: Question) -> tuple[str, dict[str, str]]:
    options = option_ids(question)
    if text is None:
        return "exact_option_id", {id: id for id in options}
    value = json.loads(text)
    if (
        not isinstance(value, dict)
        or not isinstance(value.get("id"), str)
        or not value["id"].strip()
        or not isinstance(value.get("mapping"), dict)
        or set(value["mapping"]) != options
        or any(not isinstance(action, str) or not action.strip() for action in value["mapping"].values())
    ):
        raise ValueError("action map must name every authored option")
    return value["id"], value["mapping"]


def mistake_rules(text: str, mapping: dict[str, str]) -> list[dict[str, str]]:
    value = json.loads(text)
    ids = set(mapping.values())
    if not isinstance(value, list) or any(
        not isinstance(row, dict)
        or not isinstance(row.get("name"), str)
        or not row["name"].strip()
        or not isinstance(row.get("expected"), str)
        or not isinstance(row.get("actual"), str)
        or row["expected"] not in ids
        or row["actual"] not in ids
        or row["expected"] == row["actual"]
        for row in value
    ):
        raise ValueError("mistakes must name valid and distinct expected and actual action IDs")
    rules = [{key: row[key] for key in ("name", "expected", "actual")} for row in value]
    if len({row["name"] for row in rules}) != len(rules) or len(
        {(row["expected"], row["actual"]) for row in rules}
    ) != len(rules):
        raise ValueError("mistake names and rule pairs must be unique")
    return rules


def group_trials(targets: Sequence[str], rows: Sequence[dict[str, Any]]) -> dict[str, list[dict[str, Any]]]:
    groups: dict[str, list[dict[str, Any]]] = {target: [] for target in targets}
    for row in rows:
        groups[row["target"]].append(row)
    return groups


class GradedAction(NamedTuple):
    expected: str | None
    selected: str | None


class CountedMistake(TypedDict):
    name: str
    expected: str
    actual: str
    count: int
    keys: list[list[str | int]]


def analyze_actions(
    by_target: Mapping[str, Sequence[dict[str, Any]]],
    baseline: str,
    action_id: str,
    grader: tuple[str, dict[str, str]],
    rules: Sequence[dict[str, str]],
) -> dict[str, Any]:
    def action(row: dict[str, Any]) -> GradedAction:
        item = next(item for item in row["questions"] if item["id"] == action_id)
        return GradedAction(grader[1].get(item["expected"]), grader[1].get(item["selected"]))

    # The baseline may appear last, and repeats can arrive in a different order.
    base = {(row["case_id"], row["repeat"]): action(row) for row in by_target[baseline]}
    comparisons, aggregates = [], []
    for target, rows in by_target.items():
        counts = dict.fromkeys(("improved", "regressed", "stayed_wrong", "unchanged", "noncomparable"), 0)
        changes = []
        groups: dict[str, list[str | None]] = {}
        labeled = comparable = matches = 0
        mistakes: list[CountedMistake] = [
            {
                "name": rule["name"],
                "expected": rule["expected"],
                "actual": rule["actual"],
                "count": 0,
                "keys": [],
            }
            for rule in rules
        ]
        by_mistake = {(item["expected"], item["actual"]): item for item in mistakes}

        for row in rows:
            case_id, repeat = row["case_id"], row["repeat"]
            reference = base[case_id, repeat]
            expected, after = reference if target == baseline else action(row)
            groups.setdefault(case_id, []).append(after)
            labeled += expected is not None
            if expected is not None and after is not None:
                comparable += 1
                matches += expected == after
                mistake = by_mistake.get((expected, after))
                if mistake is not None:
                    mistake["count"] += 1
                    mistake["keys"].append([case_id, repeat])

            if target == baseline:
                continue
            before = reference.selected
            if expected is None or before is None or after is None:
                disposition = "noncomparable"
            elif before == expected:
                disposition = "unchanged" if after == expected else "regressed"
            else:
                disposition = "improved" if after == expected else "stayed_wrong"
            counts[disposition] += 1
            changes.append(
                {
                    "case_id": case_id,
                    "repeat": repeat,
                    "expected": expected,
                    "before": before,
                    "after": after,
                    "changed": None if before is None or after is None else before != after,
                    "disposition": disposition,
                }
            )
        if target != baseline:
            comparisons.append(
                {
                    "target": target,
                    "counts": counts,
                    "changes": changes,
                }
            )
        repeats = []
        for case_id, group in groups.items():
            actions = Counter(action for action in group if action is not None)
            observed = sum(actions.values())
            stability = (
                "unmeasured"
                if len(group) == 1 or observed < 2
                else ("incomplete" if observed < len(group) else "stable" if len(actions) == 1 else "varied")
            )
            repeats.append(
                {
                    "case_id": case_id,
                    "scheduled": len(group),
                    "observed": observed,
                    "stability": stability,
                    "frequencies": [{"action": action, "count": count} for action, count in actions.items()],
                }
            )
        aggregates.append(
            {
                "target": target,
                "labeled": labeled,
                "comparable": comparable,
                "matches": matches,
                "mistakes": mistakes,
                "repeats": repeats,
            }
        )
    return {
        "id": action_id,
        "grader": grader[0],
        "baseline": baseline,
        "targets": aggregates,
        "comparisons": comparisons,
    }


def latency_summary(rows: Sequence[dict[str, Any]]) -> dict[str, Any]:
    timing = [row["request"]["timing"] for row in rows if row["request"] is not None]
    populations = []
    for source in ("recorded", "live_measured"):
        samples = sorted(
            row["elapsed_ms"] for row in timing if row["source"] == source and row["elapsed_ms"] is not None
        )
        n = len(samples)
        populations.append(
            {
                "source": source,
                "n": n,
                "median_ms": None if not n else (samples[(n - 1) // 2] + samples[n // 2]) / 2,
                "p95_ms": None if not n else samples[math.ceil(0.95 * n) - 1],
            }
        )
    return {
        "unit": "ms",
        "population": "dispatched_requests_with_complete_response_body",
        "quantile": "median_midpoint_p95_nearest_rank",
        "unknown": sum(row["elapsed_ms"] is None for row in timing),
        "populations": populations,
    }


def inspect_command(file: str, case_id: str) -> str:
    def quote(value: str) -> str:
        return "'" + value.replace("'", "'\\''") + "'"

    return f"urim eval inspect --report {quote(file)} --case {quote(case_id)}"


def dataset_comparison(actions: dict[str, Any], costs: Sequence[dict[str, Any]]) -> list[dict[str, Any]]:
    result = []
    for action in actions["targets"]:
        row = next(cost for cost in costs if cost["target"] == action["target"])
        known = row["estimated_cost"]["known_requests"]
        totals = row["estimated_cost"]["totals"]
        subtotal = totals[0] if len(totals) == 1 else None
        estimate = (
            None if subtotal is None or known != row["planned"] else (float(subtotal["amount"]) / row["planned"] * 1000)
        )
        result.append(
            {
                "target": row["target"],
                "case_trials": row["planned"],
                "priced_requests": known,
                "matches": action["matches"],
                "comparable_labels": action["comparable"],
                "labeled": action["labeled"],
                "labeled_match_rate": None if not action["comparable"] else action["matches"] / action["comparable"],
                "currency": None if subtotal is None else subtotal["currency"],
                "known_subtotal": None if subtotal is None else subtotal["amount"],
                "estimate_per1000": None
                if estimate is None or not math.isfinite(estimate)
                else decimal(float(f"{estimate:.12g}")),
            }
        )
    return result
