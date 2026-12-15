"""Typed ordered question authoring and checked selection access."""

from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Any, Generic, Literal, TypeAlias, TypeVar

from .boundary import from_json
from .vocabulary import QuestionKind

_Id = TypeVar("_Id", bound=str, covariant=True)


@dataclass(frozen=True)
class QuestionOption(Generic[_Id]):
    id: _Id
    description: str


@dataclass(frozen=True, kw_only=True)
class BinaryCriteria:
    yes: str
    no: str


@dataclass(frozen=True, kw_only=True)
class Noul:
    """A yes/no question. Omit criteria for a prompt shared across both provider families."""

    id: str
    instructions: str
    criteria: BinaryCriteria | None = None
    kind: Literal["binary"] = field(init=False, default=QuestionKind.NOUL.value)


@dataclass(frozen=True, kw_only=True)
class Choice(Generic[_Id]):
    """Choose one of the named options supplied by the application."""

    id: str
    instructions: str
    options: tuple[QuestionOption[_Id], ...]
    kind: Literal["choice"] = field(init=False, default=QuestionKind.CHOICE.value)

    def __post_init__(self) -> None:
        object.__setattr__(self, "options", tuple(self.options))


@dataclass(frozen=True, kw_only=True)
class Score(Generic[_Id]):
    """Rate a question on levels ordered from lowest to highest."""

    id: str
    instructions: str
    levels: tuple[QuestionOption[_Id], ...]
    kind: Literal["ordinal"] = field(init=False, default=QuestionKind.SCORE.value)

    def __post_init__(self) -> None:
        object.__setattr__(self, "levels", tuple(self.levels))


Question: TypeAlias = Noul | Choice[str] | Score[str]

# Existing imports and isinstance checks share the same classes.
BinaryQuestion = Noul
ChoiceQuestion = Choice
OrdinalQuestion = Score


def question_from_json(data: Mapping[str, Any]) -> Question:
    """Rehydrate a validated question without changing its wire representation."""
    match data["kind"]:
        case "binary":
            return from_json(Noul, data)
        case "choice":
            return from_json(Choice[str], data)
        case "ordinal":
            return from_json(Score[str], data)
    raise ValueError("Unsupported question kind")
