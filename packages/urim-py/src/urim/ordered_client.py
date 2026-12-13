"""Client-scoped routing for ordered decisions."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Literal, TypedDict, TypeVar, Unpack, overload

from .adapters import http_adapter
from .boundary import to_json
from .decision_definition import DefinitionV2, OrderedDefinition, define_decision_v2
from .decision_flow import DecisionFlow, FlowPlan, FlowPlanSuccess, FlowResult
from .decision_observer import DecisionTelemetry, ObserveDecision
from .decision_types import DecisionResult, ErrorV2, ExecutionPlan, ExecutionPlanFailureV2, FailureV2
from .define import tier
from .descriptors import DESCRIPTORS, ORDERED_HTTP_PROVIDERS
from .envelope_reader import json_v2
from .errors import ErrorCode, Issue, UrimError, invalid_definition
from .execution import AdapterV2, ClientV2, RegistrationV2, SettledV2
from .execution_lock import EmittedV2, ExecutionLock, HookIds
from .routing import RoutingPolicy
from .types import ABSENT, QuestionType, Tier, _Absent
from .vocabulary import ClientMode

_Disposition = TypeVar("_Disposition", bound=str)

_QUESTION_TYPES: dict[str, QuestionType] = {
    "binary": "noul",
    "choice": "choice",
    "ordinal": "score",
}


@dataclass(frozen=True)
class UrimRegistration:
    definition: DefinitionV2 | OrderedDefinition
    lock: ExecutionLock


class _ClientOptions(TypedDict, total=False):
    mode: Literal["dev", "prod"]
    hook_ids: HookIds
    now: Callable[[], float]
    http: Any
    deadline_ms: float | None
    on_settled: Callable[[SettledV2], Awaitable[None] | None]
    on_hook_error: Callable[[BaseException, SettledV2], None]


def default_ordered_adapters() -> tuple[AdapterV2, ...]:
    return tuple(http_adapter(DESCRIPTORS[provider]) for provider in ORDERED_HTTP_PROVIDERS)


def bind_ordered_definition(definition: DefinitionV2 | OrderedDefinition, routing: RoutingPolicy) -> DefinitionV2:
    tiers = []
    for entry in definition.tiers:
        if isinstance(entry, Tier):
            tiers.append(entry)
            continue
        provider, model = entry["provider"], entry["model"]
        prefix = f"{provider}/{model}@"
        matches = [
            t
            for t in routing.targets
            if t.capability is not None
            and t.capability.provider == provider
            and t.tier_id.startswith(prefix)
            and "@" not in t.tier_id[len(prefix) :]
        ]
        if len(matches) != 1 or (capability := matches[0].capability) is None:
            raise invalid_definition([Issue("tiers", f"Expected one scoped routing target for {provider}/{model}")])
        tiers.append(
            tier(
                provider=provider,
                model=model,
                version=matches[0].tier_id[len(prefix) :],
                camp=capability.family,
                question_types=[_QUESTION_TYPES[kind] for kind in capability.question_kinds],
            )
        )
    return define_decision_v2(
        contract=definition.contract,
        tiers=tiers,
        input=definition.input,
        questions=definition.questions,
        prepare=definition.prepare,
        image_field=definition.image_field,
    )


class UrimClient:
    def __init__(
        self,
        *,
        routing: RoutingPolicy | Mapping[str, Any],
        telemetry: DecisionTelemetry | None = None,
        credentials: Mapping[str, str] | None = None,
        adapters: Sequence[AdapterV2] | None = None,
        env: Mapping[str, str] | None = None,
        registrations: Sequence[UrimRegistration] = (),
        **options: Unpack[_ClientOptions],
    ) -> None:
        self._routing = RoutingPolicy.from_json(to_json(routing))
        self._telemetry = telemetry
        self._production = options.get("mode") == ClientMode.PROD.value
        self._registered: dict[int, tuple[DefinitionV2 | OrderedDefinition, DefinitionV2]] = {}
        bound_registrations = []
        for registration in registrations:
            definition = self._bind(registration.definition)
            self._registered[id(registration.definition)] = (registration.definition, definition)
            bound_registrations.append(RegistrationV2(definition, self._routing, registration.lock))
        self._engine = ClientV2(
            adapters=default_ordered_adapters() if adapters is None else adapters,
            env=env,
            credentials=credentials,
            registrations=bound_registrations,
            **options,
        )

    def _bind(self, definition: DefinitionV2 | OrderedDefinition) -> DefinitionV2:
        registered = self._registered.get(id(definition))
        if registered is not None:
            return registered[1]
        return bind_ordered_definition(definition, self._routing)

    def emit(self, definition: DefinitionV2 | OrderedDefinition) -> EmittedV2:
        if isinstance(definition, DecisionFlow):
            raise UrimError(ErrorCode.LOCK_VIOLATION.value, "flow execution locks are unavailable")
        return self._engine.emit(self._bind(definition), self._routing)

    @overload
    def explain(
        self,
        definition: DecisionFlow[Any],
        input: Any,
        *,
        deadline_ms: float | _Absent | None = ABSENT,
        routing_context: Mapping[str, Any] | None = None,
    ) -> FlowPlan: ...
    @overload
    def explain(
        self,
        definition: DefinitionV2 | OrderedDefinition,
        input: Any,
        *,
        deadline_ms: float | _Absent | None = ABSENT,
        routing_context: Mapping[str, Any] | None = None,
    ) -> ExecutionPlan: ...
    def explain(
        self,
        definition: DefinitionV2 | OrderedDefinition | DecisionFlow[Any],
        input: Any,
        *,
        deadline_ms: float | _Absent | None = ABSENT,
        routing_context: Mapping[str, Any] | None = None,
    ) -> ExecutionPlan | FlowPlan:
        try:
            bound = self._bind_call(definition)
        except UrimError as error:
            return ExecutionPlanFailureV2(False, ErrorV2(error.type, error.message))
        requirements = definition._required_native_confidence if isinstance(definition, DecisionFlow) else ()
        plan = self._engine.explain(
            bound,
            input,
            self._routing,
            deadline_ms=deadline_ms,
            routing_context=routing_context,
            _required_native_confidence=requirements,
        )
        if isinstance(definition, DecisionFlow) and plan.ok:
            return FlowPlanSuccess(
                True,
                plan.contract,
                plan.deadline_ms,
                plan.assumption,
                plan.steps,
                plan.routing,
                packed_question_ids=definition.packed_question_ids,
            )
        return plan

    @overload
    async def decide(
        self,
        definition: DecisionFlow[_Disposition],
        input: Any,
        *,
        routing_context: Mapping[str, Any] | None = None,
        cancel: asyncio.Event | None = None,
        deadline_ms: float | _Absent | None = ABSENT,
    ) -> FlowResult[_Disposition]: ...
    @overload
    async def decide(
        self,
        definition: DefinitionV2 | OrderedDefinition,
        input: Any,
        *,
        routing_context: Mapping[str, Any] | None = None,
        cancel: asyncio.Event | None = None,
        deadline_ms: float | _Absent | None = ABSENT,
    ) -> DecisionResult: ...
    async def decide(
        self,
        definition: DefinitionV2 | OrderedDefinition | DecisionFlow[Any],
        input: Any,
        *,
        routing_context: Mapping[str, Any] | None = None,
        cancel: asyncio.Event | None = None,
        deadline_ms: float | _Absent | None = ABSENT,
    ) -> DecisionResult | FlowResult[Any]:
        if self._telemetry is None:
            return await self._decide(
                definition,
                input,
                routing_context=routing_context,
                cancel=cancel,
                deadline_ms=deadline_ms,
            )

        async def decide(observe: ObserveDecision | None) -> DecisionResult | FlowResult[Any]:
            return await self._decide(
                definition,
                input,
                routing_context=routing_context,
                cancel=cancel,
                deadline_ms=deadline_ms,
                observe=observe,
            )

        return await self._telemetry.run(decide)

    async def _decide(
        self,
        definition: DefinitionV2 | OrderedDefinition | DecisionFlow[Any],
        input: Any,
        *,
        routing_context: Mapping[str, Any] | None,
        cancel: asyncio.Event | None,
        deadline_ms: float | _Absent | None,
        observe: ObserveDecision | None = None,
    ) -> DecisionResult | FlowResult[Any]:
        if routing_context is not None and (
            not isinstance(routing_context, Mapping) or not json_v2(dict(routing_context))
        ):
            return self._engine._settle(
                FailureV2(False, None, ErrorV2("invalid_input", "routing_context must be a JSON object"), ())
            )
        try:
            bound = self._bind_call(definition)
        except UrimError as error:
            return self._engine._settle(FailureV2(False, None, ErrorV2(error.type, error.message), ()))
        requirements = definition._required_native_confidence if isinstance(definition, DecisionFlow) else ()
        result = await self._engine._decide_and_settle(
            bound,
            input,
            self._routing,
            cancel=cancel,
            deadline_ms=deadline_ms,
            routing_context=routing_context,
            _required_native_confidence=requirements,
            observe=observe,
        )

        return definition._resolve(result) if isinstance(definition, DecisionFlow) else result

    def _bind_call(self, definition: DefinitionV2 | OrderedDefinition | DecisionFlow[Any]) -> DefinitionV2:
        if isinstance(definition, DecisionFlow):
            if self._production:
                raise UrimError(
                    ErrorCode.LOCK_VIOLATION.value, "production decision flows require graph-bound execution locks"
                )
            if self._routing.acceptance == "partial":
                raise invalid_definition(
                    [Issue("routing.acceptance", "decision flows require strict group acceptance")]
                )
            return self._bind(definition._definition)
        return self._bind(definition)

    async def flush(self) -> None:
        await self._engine.flush()
