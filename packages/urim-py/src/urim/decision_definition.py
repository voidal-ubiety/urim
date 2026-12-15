"""Author ordered questions with compact or fully resolved tiers."""

from __future__ import annotations

import re
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from types import MappingProxyType
from typing import Any, NoReturn, TypedDict

from .boundary import from_json, json_name, to_json
from .errors import Issue, invalid_definition
from .question import Choice, Noul, Question, Score
from .request_validation import decision_request_issue
from .types import ParseFail, ParseOk, SchemaAdapter, Tier
from .validation import is_json_value


@dataclass(frozen=True)
class _CapturedSchema:
    parser: Callable[[Any], ParseOk | ParseFail]
    schema: Callable[[], Any]

    def parse(self, value: Any) -> ParseOk | ParseFail:
        return self.parser(value)

    def to_json_schema(self) -> Any:
        return self.schema()


@dataclass(frozen=True)
class ResolvedDefinition:
    contract: str
    tiers: tuple[Tier, ...]
    input: SchemaAdapter
    questions: tuple[Question, ...]
    prepare: Callable[[Any], Any] | None = None
    image_field: str | None = None


class CompactTier(TypedDict):
    provider: str
    model: str


@dataclass(frozen=True)
class OrderedDefinition:
    contract: str
    tiers: tuple[Tier | Mapping[str, str], ...]
    input: SchemaAdapter
    questions: tuple[Question, ...]
    prepare: Callable[[Any], Any] | None = None
    image_field: str | None = None


def define_resolved_decision(
    *,
    contract: str,
    tiers: Sequence[Tier],
    input: SchemaAdapter,
    questions: Sequence[Question],
    image_field: str | None = None,
    prepare: Callable[[Any], Any] | None = None,
) -> ResolvedDefinition:
    captured = capture_ordered_definition(
        contract=contract,
        tiers=tiers,
        input=input,
        questions=questions,
        prepare=prepare,
        image_field=image_field,
        allow_compact=False,
    )
    return ResolvedDefinition(
        captured.contract,
        tuple(t for t in captured.tiers if isinstance(t, Tier)),
        captured.input,
        captured.questions,
        captured.prepare,
        captured.image_field,
    )


def capture_ordered_definition(
    *,
    contract: str,
    tiers: Sequence[Tier | CompactTier],
    input: SchemaAdapter,
    questions: Sequence[Question],
    image_field: str | None = None,
    prepare: Callable[[Any], Any] | None = None,
    allow_compact: bool = True,
) -> OrderedDefinition:
    def bad(message: str) -> NoReturn:
        raise invalid_definition([Issue("definition", message)])

    if (
        not isinstance(contract, str)
        or not contract
        or (image_field is not None and (not isinstance(image_field, str) or not image_field.strip()))
        or not callable(getattr(input, "parse", None))
        or not callable(getattr(input, "to_json_schema", None))
        or (prepare is not None and not callable(prepare))
    ):
        bad("invalid definition/schema/preparation")
    try:
        raw_tiers = to_json(tuple(tiers))
        raw_questions = to_json(tuple(questions))
    except Exception:
        bad("invalid definition JSON")
    if not isinstance(raw_tiers, list) or not raw_tiers or not is_json_value(raw_tiers):
        bad("invalid tiers")
    ids = set()
    captured_tiers: list[Tier | Mapping[str, str]] = []
    for t, raw in zip(tiers, raw_tiers, strict=True):
        if allow_compact and isinstance(t, Mapping):
            if set(t) != {"provider", "model"} or not all(isinstance(v, str) and v for v in t.values()):
                bad("invalid compact tier")
            captured_tiers.append(MappingProxyType({"provider": t["provider"], "model": t["model"]}))
            continue
        if not isinstance(t, Tier):
            bad("invalid tier fields")
        if (
            not all(isinstance(v, str) and v for v in (t.id, t.provider, t.model, t.version))
            or not re.fullmatch(r"[0-9A-Za-z][0-9A-Za-z.\-_]*", t.version)
            or t.id != f"{t.provider}/{t.model}@{t.version}"
            or t.id in ids
            or t.camp not in ("systemone", "decisions")
            or any(q not in ("noul", "choice", "score") for q in t.question_types)
            or len(set(t.question_types)) != len(t.question_types)
        ):
            bad("invalid or duplicate tier identity/types")
        ids.add(t.id)
        captured_tiers.append(from_json(Tier, raw))
    issue = decision_request_issue(
        {
            "family": "systemone",
            "model": "definition",
            "state": {},
            "questions": raw_questions,
            "acceptance": "strict",
            json_name("capture_raw"): False,
        }
    )
    if issue is not None:
        bad(issue.message)
    for q in raw_questions:
        allowed = {
            "id",
            "kind",
            "instructions",
            "criteria" if q["kind"] == "binary" else "options" if q["kind"] == "choice" else "levels",
        }
        if any(k not in allowed for k in q):
            bad(f'question "{q["id"]}": unknown question feature')
        if q["kind"] == "binary":
            if q["criteria"] is not None and any(k not in ("yes", "no") for k in q["criteria"]):
                bad(f'question "{q["id"]}": unknown binary criterion')
        elif any(
            k not in ("id", "description") for o in q["options" if q["kind"] == "choice" else "levels"] for k in o
        ):
            bad(f'question "{q["id"]}": unknown option feature')
    if any(not isinstance(q, (Noul, Choice, Score)) for q in questions):
        bad("invalid question type")
    # Keep typed option IDs on already immutable authored questions.
    return OrderedDefinition(
        contract,
        tuple(captured_tiers),
        _CapturedSchema(input.parse, input.to_json_schema),
        tuple(questions),
        prepare,
        image_field,
    )
