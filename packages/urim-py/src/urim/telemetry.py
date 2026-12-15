"""Opt-in OpenTelemetry integration for the ordinary client."""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from contextlib import AbstractContextManager, ExitStack, suppress
from time import time_ns
from typing import Generic, Protocol, TypeVar

from .decision_observer import DecisionEvent, DecisionTelemetry, DecisionWork, EventFields, telemetry_error_code
from .decision_types import DecisionFailure, DecisionResult


class _TelemetrySpan(Protocol):
    def set_attribute(self, name: str, value: str | bool, /) -> object: ...
    def add_event(self, name: str, fields: EventFields, time: int, /) -> object: ...
    def end(self) -> None: ...


_Span = TypeVar("_Span", bound=_TelemetrySpan)
_Result = TypeVar("_Result", bound=DecisionResult)


def _safely(operation: Callable[[], object]) -> None:
    # A failing observer cannot change decision execution.
    with suppress(Exception):
        operation()


class _OpenTelemetry(Generic[_Span]):
    def __init__(
        self,
        start_span: Callable[[str], _Span],
        use_span: Callable[[_Span], AbstractContextManager[object]],
        mark_error: Callable[[_Span], object],
    ) -> None:
        self._start_span = start_span
        self._use_span = use_span
        self._mark_error = mark_error

    def _finish(self, span: _Span, outcome: str, error_type: str | None = None) -> None:
        _safely(lambda: span.set_attribute("urim.decision.outcome", outcome))
        if error_type is not None:
            _safely(lambda: span.set_attribute("error.type", error_type))
            _safely(lambda: self._mark_error(span))

    async def run(self, decide: DecisionWork[_Result]) -> _Result:
        try:
            span = self._start_span("urim.decide")
        except Exception:
            return await decide(None)

        events: list[tuple[DecisionEvent, EventFields, int]] = []

        def observe(event: DecisionEvent, fields: EventFields) -> None:
            events.append((event, fields, time_ns()))

        scope = ExitStack()
        observer = None
        with suppress(Exception):
            scope.enter_context(self._use_span(span))
            observer = observe

        try:
            result = await decide(observer)
            if isinstance(result, DecisionFailure):
                error_type = result.error.type
                if error_type == "cancelled":
                    self._finish(span, "cancelled")
                else:
                    self._finish(span, "failure", telemetry_error_code(error_type))
            else:
                self._finish(span, "success")
                if any(name == "urim.fallback" for name, _, _ in events):
                    _safely(lambda: span.set_attribute("urim.decision.recovered", True))
            return result
        except asyncio.CancelledError:
            self._finish(span, "cancelled")
            raise
        except Exception:
            self._finish(span, "failure", "unexpected_error")
            raise
        finally:
            _safely(scope.close)
            # Keep application observer callbacks off the dispatch path.
            for name, fields, when in events:
                with suppress(Exception):
                    span.add_event(name, fields, when)
            _safely(span.end)


def open_telemetry(
    *,
    start_span: Callable[[str], _Span],
    use_span: Callable[[_Span], AbstractContextManager[object]],
    mark_error: Callable[[_Span], object],
) -> DecisionTelemetry:
    """Trace ordinary decisions using application-owned OpenTelemetry operations."""
    return _OpenTelemetry(start_span, use_span, mark_error)
