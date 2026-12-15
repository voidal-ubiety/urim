"""Checked application selection from a portable decision result."""

from dataclasses import dataclass
from typing import Generic, Literal, TypeVar, overload

from .decision_types import AnsweredQuestion, BinaryAnswer, ChoiceAnswer, DecisionResult, OrdinalAnswer, QuestionOutcome
from .question import Choice, Noul, Question, Score

_Id = TypeVar("_Id", bound=str, covariant=True)
_Selected = TypeVar("_Selected", bound=str | None, covariant=True)
_Native = TypeVar("_Native", bound=str | float, covariant=True)


@dataclass(frozen=True)
class QuestionAnswer(Generic[_Selected, _Native]):
    """A checked application selection. The portable outcome remains on the envelope."""

    selected_option_id: _Selected
    native_value: _Native


@overload
def read_answer(result: DecisionResult, question: Noul) -> QuestionAnswer[Literal["yes", "no"], float] | None: ...
@overload
def read_answer(result: DecisionResult, question: Choice[_Id]) -> QuestionAnswer[_Id, str] | None: ...
@overload
def read_answer(result: DecisionResult, question: Score[_Id]) -> QuestionAnswer[_Id | None, float] | None: ...
@overload
def read_answer(result: DecisionResult, question: Question) -> QuestionAnswer[str | None, str | float] | None: ...
def read_answer(result: DecisionResult, question: Question) -> QuestionAnswer[str | None, str | float] | None:
    """Read an answered outcome and match its selected ID to the original authored options."""
    if not result.ok:
        return None
    outcome = next((item for item in result.envelope.outcomes if item.id == question.id), None)
    return checked_answer(outcome, question)


def read_boolean(result: DecisionResult, question: Noul) -> bool | None:
    """Read the selected yes/no branch. A missing answer stays distinct from False."""
    if not isinstance(question, Noul):
        return None
    answer = read_answer(result, question)
    return None if answer is None else answer.selected_option_id == "yes"


def checked_answer(
    outcome: QuestionOutcome | None, question: Question
) -> QuestionAnswer[str | None, str | float] | None:
    if not isinstance(outcome, AnsweredQuestion) or outcome.id != question.id:
        return None

    answer = outcome.answer
    if isinstance(question, Noul) and isinstance(answer, BinaryAnswer):
        if answer.selected_option_id not in ("yes", "no"):
            return None
        return QuestionAnswer(answer.selected_option_id, answer.native_value)
    if isinstance(question, Choice) and isinstance(answer, ChoiceAnswer):
        selected = next((option.id for option in question.options if option.id == answer.selected_option_id), None)
        return None if selected is None else QuestionAnswer(selected, answer.native_value)
    if isinstance(question, Score) and isinstance(answer, OrdinalAnswer):
        if answer.selected_option_id is None:
            return QuestionAnswer(None, answer.native_value)
        selected = next((level.id for level in question.levels if level.id == answer.selected_option_id), None)
        return None if selected is None else QuestionAnswer(selected, answer.native_value)
    return None
