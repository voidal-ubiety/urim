"""Internal per-invocation observation contract."""

from collections.abc import Awaitable, Callable, Mapping
from typing import Literal, Protocol, TypeVar

from .decision_types import DecisionResult
from .errors import ErrorCode

DecisionEvent = Literal["urim.attempt", "urim.skip", "urim.fallback"]
EventFields = Mapping[str, str | int | bool]
ObserveDecision = Callable[[DecisionEvent, EventFields], None]
_Result = TypeVar("_Result", bound=DecisionResult)
DecisionWork = Callable[[ObserveDecision | None], Awaitable[_Result]]


class DecisionTelemetry(Protocol):
    async def run(self, decide: DecisionWork[_Result]) -> _Result: ...


_ERROR_CODES = frozenset(code.value for code in ErrorCode)


def telemetry_error_code(value: object) -> str:
    return value if isinstance(value, str) and value in _ERROR_CODES else "unknown_error"
