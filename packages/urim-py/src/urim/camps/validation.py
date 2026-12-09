"""Request-aware validation before native answers are reduced to labels. No mutation."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any, cast

from ..types import Definition, Question
from .shared import num

PROBABILITY_TOLERANCE = 1e-6
EXPECTATION_TOLERANCE = 1e-5


def _unit(v: Any) -> bool:
    n = num(v)
    return n is not None and 0 <= n <= 1


def _validate_one(
    q: Question, a: dict[str, Any], family: str, sentinel: bool, ids: Sequence[str], optional_score_legend: bool
) -> str | None:
    if family == "decisions" and a.get("type") == "refusal":
        return None
    expected = "predicate" if q.type == "noul" and family == "decisions" else q.type
    if a.get("type") != expected:
        return "native kind differs from the requested question"
    if q.type == "noul":
        return (
            None
            if _unit(a.get("noul" if family == "systemone" else "probability"))
            else "probability must be finite and within [0,1]"
        )
    if not _unit(a.get("confidence")):
        return "missing or invalid native confidence"
    if q.type == "choice" and (not isinstance(a.get("choice"), str) or a["choice"] not in q.options):
        return "choice is outside the requested string IDs"
    if q.type == "score":
        score = num(a.get("score"))
        if score is None or not 0 <= score <= len(ids) - 1:
            return "expected score is outside the requested index range"
        if (
            family == "systemone"
            and (not optional_score_legend or "legend" in a)
            and a.get("legend") != {str(i): q.options[id] for i, id in enumerate(ids)}
        ):
            return "score legend differs from the requested criteria"
    p = a.get("probabilities")
    if not isinstance(p, dict if family == "systemone" else list):
        return "wrong or missing native distribution shape"
    if sentinel and a["confidence"] == 0 and len(p) == 0:
        return None
    ps: list[float]
    if family == "systemone":
        values = cast(dict[str, Any], p)
        keys = [str(i) for i in range(len(ids))] if q.type == "score" else ids
        if set(values) != set(keys) or not all(_unit(values[k]) for k in keys):
            return "incomplete or invalid native distribution"
        ps = [values[k] for k in keys]
    else:
        if len(p) != len(ids):
            return "incomplete native distribution"
        by_id: dict[str, float] = {}
        positions = {id: i for i, id in enumerate(ids)}
        for row in p:
            if not isinstance(row, dict):
                return "invalid native distribution entry"
            id = row.get("label" if q.type == "score" else "value")
            if not isinstance(id, str) or id not in positions or id in by_id or not _unit(row.get("probability")):
                return "invalid or duplicate native distribution ID/probability"
            if q.type == "score" and (num(row.get("value")) is None or row["value"] != positions[id]):
                return "score position differs from requested level"
            by_id[id] = row["probability"]
        ps = [by_id[id] for id in ids]
    if abs(sum(ps) - 1) > PROBABILITY_TOLERANCE:
        return "distribution does not sum to one"
    if q.type == "score" and abs(a["score"] - sum(i * value for i, value in enumerate(ps))) > EXPECTATION_TOLERANCE:
        return "expected score disagrees with the distribution"
    if q.type == "choice" and family == "systemone" and ps[ids.index(a["choice"])] != max(ps):
        return "choice is not a modal option"
    return None


def validate_native_answers(
    d: Definition, body: Any, family: str, *, unavailable_sentinel: bool = False
) -> tuple[Mapping[str, dict[str, Any]] | None, str | None]:
    """Return unmodified native answers or a diagnostic. Refusal acceptance is the consumer's policy."""
    return validate_native_questions(d.questions, body, family, unavailable_sentinel=unavailable_sentinel)


def validate_native_questions(
    questions: Mapping[str, Question],
    body: Any,
    family: str,
    *,
    unavailable_sentinel: bool = False,
    option_order: Mapping[str, Sequence[str]] | None = None,
    optional_score_legend: bool = False,
) -> tuple[Mapping[str, dict[str, Any]] | None, str | None]:
    """Validate the exact order supplied by a compiled response context, preserving V1 defaults."""
    if not isinstance(body, dict) or "answers" not in body:
        return None, "response has no native answers"
    given = body.get("answers")
    if not isinstance(given, dict if family == "systemone" else list):
        return None, "wrong native answers shape"
    entries = (
        cast(dict[str, Any], given).items()
        if family == "systemone"
        else ((a.get("name") if isinstance(a, dict) else None, a) for a in given)
    )
    answers: dict[str, dict[str, Any]] = {}
    for name, a in entries:
        if not isinstance(name, str) or name not in questions or name in answers:
            return None, "unknown, missing or duplicate answer name for named request"
        if not isinstance(a, dict):
            return None, f'question "{name}": invalid native answer'
        answers[name] = a
    for name, q in questions.items():
        if name not in answers:
            return None, f'question "{name}" not answered'
        ids = list(q.options) if option_order is None else list(option_order.get(name, q.options))
        if len(ids) != len(q.options) or len(set(ids)) != len(ids) or set(ids) != set(q.options):
            return None, f'question "{name}": invalid explicit option order'
        issue = _validate_one(q, answers[name], family, unavailable_sentinel, ids, optional_score_legend)
        if issue is not None:
            return None, f'question "{name}": {issue}'
    return answers, None
