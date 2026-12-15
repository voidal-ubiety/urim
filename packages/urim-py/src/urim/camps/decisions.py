"""C: the OpenAI decisions body. Sources as in urim-ts src/camps/decisions.ts (checked 2026-10-28 EDT).
TODO(vendor-fact): OpenAI's confidence formula is undocumented; native choice/score confidence passes through."""

from __future__ import annotations

from typing import Any

from ..errors import UrimError
from ..types import Definition, Question, Tier
from .shared import (
    Decoded,
    DecodedFail,
    RawAnswer,
    argmax,
    binary_answer,
    native_answer,
    nonconformant,
    num,
    to_answers,
)
from .validation import validate_native_answers

PATH = "/v1/decisions"
_NATIVE_TYPE = {
    "noul": "predicate",
    "choice": "choice",
    "score": "score",
}


def _encode_question(name: str, q: Question) -> dict[str, Any]:
    base: dict[str, Any] = {
        "type": _NATIVE_TYPE[q.type],
        "name": name,
        "instructions": q.prompt,
    }
    if q.type == "choice":
        return {**base, "choices": [{"value": v, "description": t} for v, t in q.options.items()]}
    if q.type == "score":
        return {**base, "levels": [{"label": v, "description": t} for v, t in q.options.items()]}
    return base  # predicates carry no yes/no descriptions (O2; accepted 2026-10-28)


def encode(d: Definition, wire_model: str, input: Any) -> Any:
    return {
        "model": wire_model,
        # TODO(vendor-fact): exact message item wrapper is medium confidence.
        "input": [{"role": "user", "content": [{"type": "input_json", "data": input}]}],
        "questions": [_encode_question(n, q) for n, q in d.questions.items()],
    }


def _decode_one(name: str, q: Question, a: dict[str, Any], sentinel: bool) -> RawAnswer | None:
    t = a.get("type")
    if t == "predicate":
        return binary_answer(name, a.get("probability"))
    if t == "choice":
        return native_answer(name, a, a.get("choice"), a.get("choice"), sentinel)
    if t == "score":
        probs = (
            [p for p in a.get("probabilities", []) if isinstance(p, dict)]
            if isinstance(a.get("probabilities"), list)
            else []
        )
        labels = list(q.options)
        ps = []
        for label in labels:
            value = num(next((p.get("probability") for p in probs if p.get("label") == label), None))
            ps.append(-1.0 if value is None else float(value))
        selected = None if all(p < 0 for p in ps) else labels[argmax(ps)]
        return native_answer(name, a, selected, a.get("score"), sentinel)
    return None


def decode(d: Definition, tier: Tier, body: Any, *, unavailable_sentinel: bool = False) -> Decoded:
    answers, issue = validate_native_answers(d, body, "decisions", unavailable_sentinel=unavailable_sentinel)
    if answers is None:
        return nonconformant(tier, issue or "invalid native answers")
    raws: dict[str, RawAnswer] = {}
    for name, q in d.questions.items():
        a = answers[name]
        if a["type"] == "refusal":
            return DecodedFail(UrimError("refused", f'{tier.id} refused question "{name}"', tier=tier.id))
        raw = _decode_one(name, q, a, unavailable_sentinel)
        if raw is not None:
            raws[name] = raw
    return to_answers(d, tier, raws, body)
