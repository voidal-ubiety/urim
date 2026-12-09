"""Checked application selection from a portable decision result."""

from dataclasses import dataclass
from typing import Generic, Literal, TypeVar, overload

from .decision_types import AnsweredV2, BinaryAnswerV2, ChoiceAnswerV2, DecisionResult, OrdinalAnswerV2
from .question import BinaryQuestion, ChoiceQuestion, OrdinalQuestion, Question

_Id = TypeVar("_Id", bound=str, covariant=True)
_Selected = TypeVar("_Selected", bound=str | None, covariant=True)
_Native = TypeVar("_Native", bound=str | float, covariant=True)


@dataclass(frozen=True)
class QuestionAnswer(Generic[_Selected, _Native]):
    """A checked application selection. The portable outcome remains on the envelope."""

    selected_option_id: _Selected
    native_value: _Native


@overload
def read_answer(
    result: DecisionResult, question: BinaryQuestion
) -> QuestionAnswer[Literal["yes", "no"], float] | None: ...
@overload
def read_answer(result: DecisionResult, question: ChoiceQuestion[_Id]) -> QuestionAnswer[_Id, str] | None: ...
@overload
def read_answer(result: DecisionResult, question: OrdinalQuestion[_Id]) -> QuestionAnswer[_Id | None, float] | None: ...
@overload
def read_answer(result: DecisionResult, question: Question) -> QuestionAnswer[str | None, str | float] | None: ...
def read_answer(result: DecisionResult, question: Question) -> QuestionAnswer[str | None, str | float] | None:
    """Read an answered outcome and match its selected ID to the original authored options."""
    if not result.ok:
        return None
    outcome = next((item for item in result.envelope.outcomes if item.id == question.id), None)
    if not isinstance(outcome, AnsweredV2):
        return None

    answer = outcome.answer
    if isinstance(question, BinaryQuestion) and isinstance(answer, BinaryAnswerV2):
        if answer.selected_option_id not in ("yes", "no"):
            return None
        return QuestionAnswer(answer.selected_option_id, answer.native_value)
    if isinstance(question, ChoiceQuestion) and isinstance(answer, ChoiceAnswerV2):
        selected = next((option.id for option in question.options if option.id == answer.selected_option_id), None)
        return None if selected is None else QuestionAnswer(selected, answer.native_value)
    if isinstance(question, OrdinalQuestion) and isinstance(answer, OrdinalAnswerV2):
        if answer.selected_option_id is None:
            return QuestionAnswer(None, answer.native_value)
        selected = next((level.id for level in question.levels if level.id == answer.selected_option_id), None)
        return None if selected is None else QuestionAnswer(selected, answer.native_value)
    return None
