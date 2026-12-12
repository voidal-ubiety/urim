"""Compile authored choice branches into one ordered request group."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from types import MappingProxyType
from typing import Any, Generic, NoReturn, TypeVar

from .decision_definition import CompactTier, OrderedDefinition, capture_ordered_definition
from .decision_types import (
    AnsweredV2,
    ChoiceAnswerV2,
    DecisionResult,
    ExecutionPlanFailureV2,
    ExecutionPlanSuccessV2,
    FailureV2,
    SuccessV2,
)
from .errors import ErrorCode, Issue, UrimError, invalid_definition
from .question import ChoiceQuestion
from .types import SchemaAdapter, Tier

_Answer = TypeVar("_Answer", bound=str)
_Disposition = TypeVar("_Disposition", bound=str, covariant=True)


@dataclass(frozen=True, kw_only=True)
class FlowBranch(Generic[_Answer, _Disposition]):
    question: ChoiceQuestion[_Answer]
    cases: Mapping[_Answer, _Disposition | FlowBranch[Any, _Disposition]]


@dataclass(frozen=True)
class FlowStep:
    question_id: str
    selected_option_id: str


@dataclass(frozen=True, kw_only=True)
class FlowSuccess(SuccessV2, Generic[_Disposition]):
    disposition: _Disposition
    path: tuple[FlowStep, ...]


FlowResult = FlowSuccess[_Disposition] | FailureV2


@dataclass(frozen=True, kw_only=True)
class FlowPlanSuccess(ExecutionPlanSuccessV2):
    packed_question_ids: tuple[str, ...]


FlowPlan = FlowPlanSuccess | ExecutionPlanFailureV2


@dataclass(frozen=True)
class _QuestionEdge:
    question_id: str


@dataclass(frozen=True)
class DecisionFlow(Generic[_Disposition]):
    _definition: OrderedDefinition
    _start: str
    _graph: Mapping[str, Mapping[str, _QuestionEdge | _Disposition]]
    _required_native_confidence: tuple[str, ...]

    @property
    def packed_question_ids(self) -> tuple[str, ...]:
        return tuple(self._graph)

    def _resolve(self, result: DecisionResult) -> FlowResult[_Disposition]:
        if not result.ok:
            return result

        outcomes = {outcome.id: outcome for outcome in result.envelope.outcomes}
        path: list[FlowStep] = []
        question_id = self._start
        while True:
            outcome = outcomes.get(question_id)
            if not isinstance(outcome, AnsweredV2) or not isinstance(outcome.answer, ChoiceAnswerV2):
                raise UrimError(ErrorCode.INTERNAL.value, "accepted flow reply is missing a checked choice")
            selected = outcome.answer.selected_option_id
            edge = self._graph[question_id].get(selected)
            if edge is None:
                raise UrimError(ErrorCode.INTERNAL.value, "accepted flow reply has an unknown choice")
            path.append(FlowStep(question_id, selected))
            if isinstance(edge, _QuestionEdge):
                question_id = edge.question_id
                continue
            return FlowSuccess(
                True, result.envelope, None, result.attempts, result.routing, disposition=edge, path=tuple(path)
            )


def _invalid(message: str) -> NoReturn:
    raise invalid_definition([Issue("flow", message)])


def define_decision_flow(
    *,
    contract: str,
    input: SchemaAdapter,
    tiers: Sequence[Tier | CompactTier],
    start: FlowBranch[Any, _Disposition],
    image_field: str | None = None,
    required_native_confidence: Sequence[str] = (),
) -> DecisionFlow[_Disposition]:
    if not isinstance(start, FlowBranch):
        _invalid("expected a starting branch")

    questions: list[ChoiceQuestion[str]] = []
    graph: dict[str, Mapping[str, _QuestionEdge | _Disposition]] = {}
    seen: set[int] = set()
    active: set[int] = set()
    pending = [(start, False)]
    while pending:
        node, exiting = pending.pop()
        node_id = id(node)
        if exiting:
            active.remove(node_id)
            seen.add(node_id)
            continue
        if node_id in active:
            _invalid("cyclic question branches")
        if node_id in seen:
            continue

        question, cases = getattr(node, "question", None), getattr(node, "cases", None)
        if (
            not isinstance(question, ChoiceQuestion)
            or not isinstance(question.id, str)
            or not isinstance(cases, Mapping)
        ):
            _invalid("a branch needs a choice question and explicit cases")
        if question.id in graph:
            _invalid(f'distinct branches reuse question ID "{question.id}"')
        edges: dict[str, _QuestionEdge | _Disposition] = {}
        children: list[FlowBranch[Any, _Disposition]] = []
        for option in question.options:
            option_id = getattr(option, "id", None)
            if not isinstance(option_id, str) or option_id not in cases or option_id in edges:
                _invalid(f'"{question.id}" needs exactly one case for each declared option')
            child = node.cases[option_id]
            if isinstance(child, FlowBranch):
                child_id = getattr(getattr(child, "question", None), "id", None)
                if not isinstance(child_id, str):
                    _invalid("invalid child question")
                edges[option_id] = _QuestionEdge(child_id)
                children.append(child)
            elif isinstance(child, str) and child:
                edges[option_id] = child
            else:
                _invalid("a case needs a disposition or a branch with a known input")

        if len(cases) != len(edges):
            _invalid(f'unknown case for "{question.id}"')
        graph[question.id] = MappingProxyType(edges)
        questions.append(question)
        active.add(node_id)
        pending.append((node, True))
        pending.extend((child, False) for child in reversed(children))

    if (
        not isinstance(required_native_confidence, (list, tuple))
        or any(
            not isinstance(question_id, str) or question_id not in graph for question_id in required_native_confidence
        )
        or len(set(required_native_confidence)) != len(required_native_confidence)
    ):
        _invalid("native confidence must name distinct flow questions")

    definition = capture_ordered_definition(
        contract=contract, tiers=tiers, input=input, questions=questions, image_field=image_field
    )
    return DecisionFlow(definition, start.question.id, MappingProxyType(graph), tuple(required_native_confidence))
