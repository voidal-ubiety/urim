"""C: the systemone body (spoken by every descriptor whose camp is systemone).
Body shape per the systemone descriptors' vendor sources (checked 2026-10-28 EDT)."""

from __future__ import annotations

from typing import Any

from ..types import Definition, Question, Tier
from .shared import (
    Decoded,
    RawAnswer,
    argmax,
    binary_answer,
    native_answer,
    nonconformant,
    num,
    score_labels,
    to_answers,
)
from .validation import validate_native_answers

PATH = "/v1/systemone"


def _criteria(q: Question) -> Any:
    if q.type == "choice":
        return dict(q.options)
    if q.type == "score":
        return list(q.options.values())  # ordered; index = level from 0
    return {"true": q.options["yes"], "false": q.options["no"]}


def encode(d: Definition, wire_model: str, state: Any) -> Any:
    return {
        "model": wire_model,
        "state": state,
        "questions": {
            name: {
                "type": q.type,
                "instructions": q.prompt,
                "criteria": _criteria(q),
            }
            for name, q in d.questions.items()
        },
    }


def _decode_one(name: str, q: Question, a: Any, sentinel: bool) -> RawAnswer | None:
    if not isinstance(a, dict):
        return None
    if q.type == "noul":
        return binary_answer(name, a.get("noul"))
    if q.type == "choice":
        return native_answer(name, a, a.get("choice"), a.get("choice"), sentinel)
    labels = score_labels(q)
    given = a.get("probabilities")
    probs: dict[str, Any] = given if isinstance(given, dict) else {}
    ps = [num(probs.get(str(i))) for i in range(len(labels))]
    vals = [-1.0 if p is None else p for p in ps]
    label = None if all(v < 0 for v in vals) else labels[argmax(vals)]
    return native_answer(name, a, label, a.get("score"), sentinel)


def decode(d: Definition, tier: Tier, body: Any, *, unavailable_sentinel: bool = False) -> Decoded:
    answers, issue = validate_native_answers(d, body, "systemone", unavailable_sentinel=unavailable_sentinel)
    if answers is None:
        return nonconformant(tier, issue or "invalid native answers")
    raws = {}
    for name, q in d.questions.items():
        raw = _decode_one(name, q, answers[name], unavailable_sentinel)
        if raw is not None:
            raws[name] = raw
    return to_answers(d, tier, raws, body)
