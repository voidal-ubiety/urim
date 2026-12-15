"""Policy-based execution with registered production identity."""

from __future__ import annotations

import asyncio
import inspect
import logging
import math
import os
from collections.abc import Awaitable, Callable, Iterator, Mapping, Sequence
from dataclasses import dataclass, replace
from typing import Any, Literal, Protocol

from .boundary import from_json, to_json
from .camps import request_id_of
from .client import _iso, _now_ms, _send_once
from .cost import ExposureState, admit_cost, cost_trace, estimate_decision_cost
from .decision_definition import ResolvedDefinition
from .decision_observer import ObserveDecision, telemetry_error_code
from .decision_types import (
    AnsweredQuestion,
    CompiledRequest,
    CompileFailure,
    CompileResult,
    CostPolicy,
    DecisionAttempt,
    DecisionCostEstimate,
    DecisionError,
    DecisionFailure,
    DecisionResult,
    DecisionTiming,
    DecodedFailure,
    DecodedReply,
    ExecutionPlan,
    ExecutionPlanFailure,
    ExecutionPlanSuccess,
    FailureBranch,
    MetricAssessment,
    PlanStep,
    RoutingTrace,
)
from .descriptors import (
    DESCRIPTORS,
    inactive_model_reason,
    is_cloudflare_clef_scope,
    is_gemini_decisions_scope,
    is_microsoft_decisions_scope,
)
from .errors import UrimError
from .execution_lock import (
    AdapterRevision,
    CapturedExecution,
    EmittedExecution,
    ExecutionLock,
    HookIds,
    RuntimeBindings,
    capture_execution,
    emit_execution,
    parse_execution_lock,
    pins_current,
    validate_execution_lock,
)
from .quality import evaluate_quality
from .recorded_transport import RecordedTransport
from .request import _compile_captured_request
from .response import build_decision_result, decode_decision_reply
from .routing import RoutingPolicy, RoutingSelection, choose_route
from .routing import RoutingTarget as RoutingTarget
from .testing import SendIO
from .types import ABSENT, WireReply, WireRequest, _Absent
from .validation import is_json_value


class DecisionAdapter(Protocol):
    @property
    def provider(self) -> str: ...
    @property
    def credential_env(self) -> str | None: ...
    async def send_compiled(self, compiled: CompiledRequest, io: SendIO) -> WireReply: ...


@dataclass
class _CompiledSender:
    adapter: DecisionAdapter
    compiled: CompiledRequest
    provider: str = "*"
    credential_env: str | None = None
    before_send: Callable[[], None] | None = None
    credential_override: bool = False

    async def send(self, req: WireRequest, io: SendIO) -> WireReply:
        if io.cancel.is_set():
            raise UrimError("cancelled", "aborted")
        if self.before_send is not None:
            self.before_send()
        if self.credential_override:
            io = replace(io, credential_override=True)
        return await self.adapter.send_compiled(self.compiled, io)


def _data(e: UrimError) -> DecisionError:
    return DecisionError(
        e.type,
        e.message,
        ABSENT if e.tier is None else e.tier,
        ABSENT if e.request_id is None else e.request_id,
        ABSENT if e.status is None else e.status,
        ABSENT if e.retry_after_ms is None else e.retry_after_ms,
    )


@dataclass(frozen=True)
class _Prepared:
    d: ResolvedDefinition
    policy: RoutingPolicy
    contract_hash: str
    compiled: tuple[CompileResult, ...]
    emitted: EmittedExecution
    required_native_confidence: tuple[str, ...]


def _prepare(
    captured: CapturedExecution, input: Any, required_native_confidence: tuple[str, ...]
) -> _Prepared | DecisionError:
    d, policy, contract_hash = captured.d, captured.policy, captured.emitted.hash
    try:
        p = d.input.parse(input)
        if not p.ok:
            return DecisionError("invalid_input", "input schema rejected the value")
        prepared = p.value if d.prepare is None else d.prepare(p.value)
    except Exception:
        return DecisionError("invalid_input", "input schema or preparation failed")

    compiled = []
    for tier in d.tiers:
        target = next(t for t in policy.targets if t.tier_id == tier.id)
        if required_native_confidence and (
            target.capability is None or target.capability.native_choice_confidence is not True
        ):
            required = ", ".join(required_native_confidence)
            c: CompileResult = CompileFailure(
                False,
                None,
                DecisionError(
                    "invalid_definition", f"scoped target does not declare native confidence for {required}", tier.id
                ),
            )
        else:
            c = _compile_captured_request(
                d,
                tier.id,
                prepared,
                prepared=True,
                capability=target.capability,
                endpoint=target.endpoint,
                api_version=target.api_version,
                feature_headers=target.feature_headers,
                acceptance=policy.acceptance,
                capture_raw=policy.capture_raw,
            )
        compiled.append(c)
        if not c.ok and (c.error.type != "invalid_definition" or not policy.skip_unsupported):
            return c.error
    return _Prepared(d, policy, contract_hash, tuple(compiled), captured.emitted, required_native_confidence)


@dataclass(frozen=True)
class SettledDecision:
    settled: Literal["urim/2"]
    result: DecisionResult


@dataclass(frozen=True)
class PolicyBoundRegistration:
    definition: ResolvedDefinition
    policy: RoutingPolicy
    lock: ExecutionLock


class PolicyClient:
    def __init__(
        self,
        *,
        adapters: Sequence[DecisionAdapter],
        env: Mapping[str, str] | None = None,
        credentials: Mapping[str, str] | None = None,
        mode: Literal["dev", "prod"] = "dev",
        hook_ids: HookIds | None = None,
        registrations: Sequence[PolicyBoundRegistration] = (),
        now: Callable[[], float] | None = None,
        http: Any = None,
        deadline_ms: float | None = None,
        on_settled: Callable[[SettledDecision], Awaitable[None] | None] | None = None,
        on_hook_error: Callable[[BaseException, SettledDecision], None] | None = None,
    ) -> None:
        if mode not in ("dev", "prod"):
            raise UrimError("lock_violation", "invalid client mode")
        self._mode = mode
        self._hook_ids = from_json(HookIds, to_json(hook_ids or HookIds()))
        self._custom_now = now is not None
        self._adapters = tuple(adapters)
        self._credentials = {
            provider: value if isinstance(value, str) else "" for provider, value in (credentials or {}).items()
        }
        environment = os.environ if env is None else env
        self._default_credentials: dict[int, str] = {}
        for adapter in self._adapters:
            name = adapter.credential_env
            if name is None or (adapter.provider != "*" and adapter.provider in self._credentials):
                continue
            value = environment.get(name)
            alternate = getattr(adapter, "fallback_credential_env", None)
            if isinstance(alternate, str) and (value is None or value == ""):
                value = environment.get(alternate)
            self._default_credentials[id(adapter)] = value if isinstance(value, str) else ""
        self._now = now or _now_ms
        self._http = http
        if deadline_ms is not None and not (
            type(deadline_ms) in (int, float) and math.isfinite(deadline_ms) and deadline_ms > 0
        ):
            raise UrimError("invalid_definition", "deadline_ms must be finite and positive")
        self._deadline_ms = deadline_ms
        self._hook = on_settled
        self._hook_error = on_hook_error
        self._pending: set[asyncio.Task[None]] = set()
        self._warned = False
        self._registrations: list[tuple[ResolvedDefinition, ExecutionLock]] = []
        for registration in registrations:
            parsed = parse_execution_lock(to_json(registration.lock))
            if not parsed.ok:
                raise UrimError("lock_violation", "invalid registered execution lock")
            validate_execution_lock(parsed.value, self.emit(registration.definition, registration.policy))
            self._registrations.append((registration.definition, parsed.value))
        if mode == "prod" and not self._registrations:
            raise UrimError("lock_violation", "production requires registered definition/policy locks")

    def _bindings(self) -> RuntimeBindings:
        hooks = tuple(
            k
            for k, present in (
                ("on_settled", self._hook is not None),
                ("on_hook_error", self._hook_error is not None),
                ("clock", self._custom_now),
                ("transport", self._http is not None),
            )
            if present
        )
        return RuntimeBindings(
            tuple(AdapterRevision(a.provider, getattr(a, "revision", None)) for a in self._adapters),
            self._hook_ids,
            hooks,
            self._deadline_ms,
        )

    def emit(self, definition: ResolvedDefinition, policy: RoutingPolicy) -> EmittedExecution:
        return emit_execution(definition, policy, self._bindings())

    def _capture(self, definition: ResolvedDefinition, policy: RoutingPolicy) -> CapturedExecution | DecisionError:
        try:
            c = capture_execution(definition, policy, self._bindings())
            if self._mode == "prod":
                registration = next(
                    (
                        lock
                        for d, lock in self._registrations
                        if d is definition and lock.contract.hash == c.emitted.hash
                    ),
                    None,
                )
                if registration is None:
                    return DecisionError("lock_violation", "unregistered or changed execution")
                validate_execution_lock(registration, c.emitted)
            if type(self._http) is not RecordedTransport:
                for tier in c.d.tiers:
                    if reason := inactive_model_reason(tier.provider, tier.model):
                        return DecisionError("invalid_definition", reason, tier.id)
            return c
        except Exception as error:
            return DecisionError(
                error.type if isinstance(error, UrimError) else "invalid_definition",
                error.message if isinstance(error, UrimError) else "invalid definition or policy",
            )

    def _allowed_deadline(self, deadline: float | None) -> bool:
        return (
            self._mode != "prod"
            or self._deadline_ms is None
            or (deadline is not None and deadline <= self._deadline_ms)
        )

    def _adapter_for(self, provider: str) -> DecisionAdapter | None:
        adapter = next((a for a in self._adapters if a.provider == provider), None) or next(
            (a for a in self._adapters if a.provider == "*"), None
        )
        return adapter if callable(getattr(adapter, "send_compiled", None)) else None

    @staticmethod
    def _missing_adapter(tier: str) -> DecisionError:
        return DecisionError("invalid_definition", "no compiled-send adapter for tier", tier)

    def _route(
        self,
        prepared: _Prepared,
        context: Mapping[str, Any] | None,
    ) -> tuple[RoutingTrace | _Absent, DecisionError | None]:
        policy = prepared.policy
        if isinstance(policy.selection, _Absent):
            return ABSENT, None
        if context is not None and (not isinstance(context, Mapping) or not is_json_value(dict(context))):
            return ABSENT, DecisionError("invalid_input", "routing_context must be a JSON object")
        tiers = {tier.id: (tier, c) for tier, c in zip(prepared.d.tiers, prepared.compiled, strict=True)}

        def eligible(tier_id: str) -> bool:
            tier, compiled = tiers[tier_id]
            adapter = self._adapter_for(tier.provider)
            return compiled.ok and adapter is not None

        routing, error = choose_route(policy.selection, context or {}, eligible, policy.skip_unsupported)
        if not prepared.required_native_confidence or isinstance(routing, _Absent) or not routing.skipped:
            return routing, error
        skipped = tuple(
            replace(skip, message=compiled.error.message) if not compiled.ok else skip
            for skip in routing.skipped
            for _, compiled in (tiers[skip.tier_id],)
        )
        detail = skipped[0].message
        if error is not None and error.type == "invalid_definition" and isinstance(detail, str):
            error = replace(error, message=detail)
        return replace(routing, skipped=skipped), error

    async def decide(
        self,
        definition: ResolvedDefinition,
        input: Any,
        policy: RoutingPolicy,
        *,
        cancel: asyncio.Event | None = None,
        routing_context: Mapping[str, Any] | None = None,
        deadline_ms: float | _Absent | None = ABSENT,
        _required_native_confidence: tuple[str, ...] = (),
    ) -> DecisionResult:
        return await self._decide_and_settle(
            definition,
            input,
            policy,
            cancel=cancel,
            deadline_ms=deadline_ms,
            routing_context=routing_context,
            _required_native_confidence=_required_native_confidence,
        )

    async def _decide_and_settle(
        self,
        definition: ResolvedDefinition,
        input: Any,
        policy: RoutingPolicy,
        *,
        cancel: asyncio.Event | None,
        routing_context: Mapping[str, Any] | None,
        deadline_ms: float | _Absent | None,
        _required_native_confidence: tuple[str, ...] = (),
        observe: ObserveDecision | None = None,
    ) -> DecisionResult:
        deadline = self._deadline_ms if isinstance(deadline_ms, _Absent) else deadline_ms
        result = await self._decide(
            definition,
            input,
            policy,
            cancel=cancel,
            deadline_ms=deadline,
            routing_context=routing_context,
            _required_native_confidence=_required_native_confidence,
            observe=observe,
        )
        return self._settle(result)

    def _settle(self, result: DecisionResult) -> DecisionResult:
        if self._hook is not None:
            record = SettledDecision("urim/2", result)
            hook = self._hook

            async def invoke() -> None:
                try:
                    value = hook(record)
                    if inspect.isawaitable(value):
                        await value
                except Exception as error:
                    try:
                        if self._hook_error is not None:
                            self._hook_error(error, record)
                        elif not self._warned:
                            self._warned = True
                            logging.getLogger("urim").warning("urim: on_settled failed")
                    except Exception:
                        pass

            pending = asyncio.create_task(invoke())
            self._pending.add(pending)
            pending.add_done_callback(self._pending.discard)
        return result

    @staticmethod
    def _plan_step(p: _Prepared, index: int, state: ExposureState, budget_fallback: bool) -> PlanStep:
        tier, compiled = p.d.tiers[index], p.compiled[index]
        target = next(t for t in p.policy.targets if t.tier_id == tier.id)
        timeout = None if isinstance(target.timeout_ms, _Absent) else target.timeout_ms
        if not compiled.ok:
            return PlanStep(
                tier.id, "skip_unsupported", timeout, error=compiled.error if p.required_native_confidence else ABSENT
            )
        policy = p.policy.cost
        if isinstance(policy, _Absent):
            return PlanStep(tier.id, "call", timeout)
        quote = estimate_decision_cost(compiled.compiled, policy)
        admitted = admit_cost(policy, quote, state)
        action: Literal["call", "skip_budget", "stop_budget"] = (
            "call" if admitted else "skip_budget" if budget_fallback else "stop_budget"
        )
        return PlanStep(tier.id, action, timeout, cost_trace(policy, quote, state, admitted))

    @staticmethod
    def _exposure_after(step: PlanStep, before: ExposureState) -> ExposureState:
        return (
            before
            if isinstance(step.cost, _Absent)
            else ExposureState(step.cost.reserved_after, step.cost.unknown_after)
        )

    def _static_plan(self, p: _Prepared) -> tuple[PlanStep, ...] | DecisionError:
        steps = []
        state = ExposureState()
        for index, tier in enumerate(p.d.tiers):
            if p.compiled[index].ok and self._adapter_for(tier.provider) is None:
                return self._missing_adapter(tier.id)
            step = self._plan_step(p, index, state, "budget" in p.policy.on)
            steps.append(step)
            state = self._exposure_after(step, state)
            if step.action == "stop_budget":
                break
        return tuple(steps)

    def _contextual_plan(self, p: _Prepared, selection: RoutingSelection, primary: str) -> tuple[PlanStep, ...]:
        indices = {tier.id: index for index, tier in enumerate(p.d.tiers)}
        budget_target = next((edge.tier_id for edge in selection.on_failure if edge.reason == "budget"), None)

        def path(tier_id: str, state: ExposureState, seen: frozenset[str]) -> tuple[PlanStep, ...]:
            index = indices[tier_id]
            visited = seen | {tier_id}
            next_budget = budget_target if budget_target is not None and budget_target not in visited else None
            step = self._plan_step(p, index, state, next_budget is not None)
            if self._adapter_for(p.d.tiers[index].provider) is None:
                step = PlanStep(tier_id, "skip_unsupported", step.timeout_ms)
            if step.action == "skip_budget" and next_budget is not None:
                return (step, *path(next_budget, state, visited))
            if step.action != "call":
                return (step,)
            # Every hypothetical failure starts from this branch's reservation and visited tiers.
            after = self._exposure_after(step, state)
            branches = tuple(
                FailureBranch(edge.reason, path(edge.tier_id, after, visited))
                for edge in selection.on_failure
                if edge.tier_id not in visited
            )
            return (replace(step, on_failure=branches) if branches else step,)

        return path(primary, ExposureState(), frozenset())

    def explain(
        self,
        definition: ResolvedDefinition,
        input: Any,
        policy: RoutingPolicy,
        *,
        deadline_ms: float | _Absent | None = ABSENT,
        routing_context: Mapping[str, Any] | None = None,
        _required_native_confidence: tuple[str, ...] = (),
    ) -> ExecutionPlan:
        deadline = self._deadline_ms if isinstance(deadline_ms, _Absent) else deadline_ms
        if deadline is not None and not (type(deadline) in (int, float) and math.isfinite(deadline) and deadline > 0):
            return ExecutionPlanFailure(
                False, DecisionError("invalid_input", "deadline_ms must be finite and positive")
            )
        if not self._allowed_deadline(deadline):
            return ExecutionPlanFailure(
                False, DecisionError("lock_violation", "per-call deadline cannot widen the pinned default")
            )
        captured = self._capture(definition, policy)
        p = captured if isinstance(captured, DecisionError) else _prepare(captured, input, _required_native_confidence)
        if isinstance(p, DecisionError):
            return ExecutionPlanFailure(False, p)
        routing, route_error = self._route(p, routing_context)
        if route_error is not None:
            return ExecutionPlanFailure(False, route_error, routing)
        selection = p.policy.selection
        if not isinstance(routing, _Absent) and not isinstance(selection, _Absent):
            assert routing.primary_tier_id is not None
            return ExecutionPlanSuccess(
                True,
                p.d.contract,
                deadline,
                "conditional_on_attempt_failure",
                self._contextual_plan(p, selection, routing.primary_tier_id),
                routing,
            )
        steps = self._static_plan(p)
        if isinstance(steps, DecisionError):
            return ExecutionPlanFailure(False, steps)
        return ExecutionPlanSuccess(True, p.d.contract, deadline, "all_reached_attempts_fall_back", steps, routing)

    async def flush(self) -> None:
        while self._pending:
            await asyncio.gather(*tuple(self._pending), return_exceptions=True)

    async def _decide(
        self,
        definition: ResolvedDefinition,
        input: Any,
        policy: RoutingPolicy,
        *,
        cancel: asyncio.Event | None = None,
        deadline_ms: float | None = None,
        routing_context: Mapping[str, Any] | None = None,
        _required_native_confidence: tuple[str, ...] = (),
        observe: ObserveDecision | None = None,
    ) -> DecisionResult:
        attempts: list[DecisionAttempt] = []

        def record_attempt(attempt: DecisionAttempt, index: int, *, skipped: bool = False) -> None:
            attempts.append(attempt)
            if observe is not None:
                observe(
                    "urim.skip" if skipped else "urim.attempt",
                    {
                        "urim.tier.index": index,
                        "urim.attempt.outcome": attempt.outcome
                        if skipped or not isinstance(attempt.error, DecisionError)
                        else telemetry_error_code(attempt.error.type),
                        "urim.attempt.adapter_entered": isinstance(attempt.timing, DecisionTiming)
                        and attempt.timing.dispatch_started,
                    },
                )

        request_ids: dict[str, str] = {}
        routing: RoutingTrace | _Absent = ABSENT

        def fail(e: DecisionError) -> DecisionFailure:
            return DecisionFailure(False, None, e, tuple(attempts), routing)

        def finish(result: DecisionResult) -> DecisionResult:
            return result if isinstance(routing, _Absent) else replace(result, routing=routing)

        def cancelled() -> bool:
            return cancel is not None and cancel.is_set()

        if cancelled():
            return fail(DecisionError("cancelled", "aborted"))
        started = self._now()
        at = _iso(started)
        if deadline_ms is not None and not (
            type(deadline_ms) in (int, float) and math.isfinite(deadline_ms) and deadline_ms > 0
        ):
            return fail(DecisionError("invalid_input", "deadline_ms must be finite and positive"))
        if not self._allowed_deadline(deadline_ms):
            return fail(DecisionError("lock_violation", "per-call deadline cannot widen the pinned default"))
        captured = self._capture(definition, policy)
        preparation = (
            captured if isinstance(captured, DecisionError) else _prepare(captured, input, _required_native_confidence)
        )
        if isinstance(preparation, DecisionError):
            return fail(preparation)
        d, policy, contract_hash, compiled = (
            preparation.d,
            preparation.policy,
            preparation.contract_hash,
            preparation.compiled,
        )

        routing, route_error = self._route(preparation, routing_context)
        if observe is not None and isinstance(routing, RoutingTrace) and routing.skipped:
            indices = {tier.id: index for index, tier in enumerate(d.tiers)}
            for skip in routing.skipped:
                fields: dict[str, str | int | bool] = {
                    "urim.attempt.outcome": "skipped_unsupported",
                    "urim.attempt.adapter_entered": False,
                }
                if skip.tier_id in indices:
                    fields["urim.tier.index"] = indices[skip.tier_id]
                observe("urim.skip", fields)
        if route_error is not None:
            return fail(route_error)
        # The envelope assigns the primary role from tier order and retains the original execution hash.
        result_definition = d
        if not isinstance(routing, _Absent):
            primary = next(tier for tier in d.tiers if tier.id == routing.primary_tier_id)
            result_definition = replace(d, tiers=(primary, *(tier for tier in d.tiers if tier.id != primary.id)))
        selection = policy.selection
        fallback: dict[str, str] = (
            {} if isinstance(selection, _Absent) else {step.reason: step.tier_id for step in selection.on_failure}
        )

        def continues(error: DecisionError) -> bool:
            reasons = policy.on if isinstance(selection, _Absent) else fallback
            return error.type != "lock_violation" and error.type in reasons

        def pins() -> bool:
            return self._mode != "prod" or pins_current(d, preparation.emitted, self._bindings().adapters)

        exposure = ExposureState()
        spent = False
        last: DecisionResult | None = None
        rejected: tuple[Any, DecodedReply] | None = None

        def route_indices() -> Iterator[int]:
            if isinstance(routing, _Absent):
                yield from range(len(d.tiers))
                return
            by_id = {tier.id: i for i, tier in enumerate(d.tiers)}
            visited: set[str] = set()
            tier_id = routing.primary_tier_id
            while tier_id is not None and tier_id not in visited:
                visited.add(tier_id)
                yield by_id[tier_id]
                tier_id = fallback.get(last.error.type) if last is not None and not last.ok else None

        next_fallback: tuple[int, str] | None = None
        for index in route_indices():
            tier, c = d.tiers[index], compiled[index]
            if cancelled():
                return fail(DecisionError("cancelled", "aborted"))
            if not pins():
                return fail(DecisionError("lock_violation", "execution pins changed"))
            if observe is not None and next_fallback is not None:
                from_index, reason = next_fallback
                observe(
                    "urim.fallback",
                    {
                        "urim.fallback.from_index": from_index,
                        "urim.fallback.to_index": index,
                        "urim.fallback.reason": telemetry_error_code(reason),
                    },
                )
                next_fallback = None
            if not c.ok:
                record_attempt(DecisionAttempt(tier.id, "skipped_unsupported", 0, error=c.error), index, skipped=True)
                continue
            adapter = self._adapter_for(tier.provider)
            if adapter is None:
                return fail(self._missing_adapter(tier.id))
            target = next(t for t in policy.targets if t.tier_id == tier.id)
            cost_policy = None if isinstance(policy.cost, _Absent) else policy.cost
            before = exposure
            quote = None if cost_policy is None else estimate_decision_cost(c.compiled, cost_policy)
            t0 = self._now()
            remaining = None if deadline_ms is None else 0 if spent else max(0, deadline_ms - (t0 - started))
            allocation = None if isinstance(target.timeout_ms, _Absent) else target.timeout_ms
            allocation_binds = allocation is not None and (remaining is None or allocation < remaining)
            effective = allocation if allocation_binds else remaining
            dispatch_started = False
            blocked_by_total = False
            if cancelled():
                return fail(DecisionError("cancelled", "aborted"))
            if (
                remaining != 0
                and cost_policy is not None
                and quote is not None
                and not admit_cost(cost_policy, quote, before)
            ):
                budget_error = DecisionError("budget", "known estimated exposure exceeds configured cap", tier.id)
                record_attempt(
                    DecisionAttempt(
                        tier.id,
                        "skipped_budget",
                        0,
                        error=budget_error,
                        capability=c.compiled.capability,
                        cost=cost_trace(cost_policy, quote, before, False),
                        timing=DecisionTiming(allocation, remaining, effective, None, False),
                    ),
                    index,
                    skipped=True,
                )
                last = fail(budget_error)
                if not continues(budget_error):
                    return last
                if observe is not None:
                    next_fallback = (index, "budget")
                continue

            def begin(
                cost_policy: CostPolicy | None = cost_policy,
                quote: DecisionCostEstimate | None = quote,
                before: ExposureState = before,
            ) -> None:
                nonlocal exposure, dispatch_started, blocked_by_total, remaining, effective, allocation_binds
                if cancelled():
                    raise UrimError("cancelled", "aborted")
                if deadline_ms is not None and self._now() - started >= deadline_ms:
                    blocked_by_total = True
                    remaining = 0
                    effective = 0
                    allocation_binds = False
                    raise UrimError("timeout", "total deadline exhausted before adapter entry")
                if not pins():
                    raise UrimError("lock_violation", "execution pins changed before adapter entry")
                dispatch_started = True
                if cost_policy is not None and quote is not None:
                    trace = cost_trace(cost_policy, quote, before, True)
                    exposure = ExposureState(trace.reserved_after, trace.unknown_after)

            w = c.compiled.wire
            credential = self._credentials.get(tier.provider, self._default_credentials.get(id(adapter), ""))
            try:
                sent, deadline_spent = await _send_once(
                    _CompiledSender(
                        adapter, c.compiled, before_send=begin, credential_override=tier.provider in self._credentials
                    ),
                    tier,
                    WireRequest(
                        tier_id=w.tier_id,
                        camp=w.camp,
                        path=w.path,
                        url=w.url,
                        body=w.body,
                    ),
                    credential,
                    self._http,
                    cancel,
                    effective,
                )
            except asyncio.CancelledError:
                if observe is not None and dispatch_started:
                    observe(
                        "urim.attempt",
                        {
                            "urim.tier.index": index,
                            "urim.attempt.outcome": "cancelled",
                            "urim.attempt.adapter_entered": True,
                        },
                    )
                raise
            deadline_spent = deadline_spent or blocked_by_total
            spent = spent or (deadline_spent and not allocation_binds)
            if cancelled():
                rid = sent.request_id if isinstance(sent, UrimError) else request_id_of(tier, sent)
                sent = UrimError("cancelled", "aborted", tier=tier.id, request_id=rid)
            latency_ms = max(0, self._now() - t0)
            if not cancelled() and not pins():
                sent = UrimError("lock_violation", "execution pins changed during send", tier=tier.id)
            descriptor = DESCRIPTORS.get(tier.provider)
            unavailable_sentinel = descriptor is not None and descriptor.confidence_unavailable_sentinel is True
            gemini_decisions = is_gemini_decisions_scope(
                tier.provider, c.compiled.request.model, c.compiled.wire.url, c.compiled.api_version
            )
            cloudflare_clef_rest = is_cloudflare_clef_scope(
                tier.provider, c.compiled.request.model, c.compiled.wire.url, c.compiled.api_version
            )
            microsoft_decisions = is_microsoft_decisions_scope(
                tier.provider, c.compiled.wire.url, c.compiled.api_version
            )
            decoded = (
                None
                if isinstance(sent, UrimError)
                else decode_decision_reply(
                    c.compiled.request,
                    tier,
                    sent,
                    unavailable_sentinel=unavailable_sentinel,
                    gemini_decisions=gemini_decisions,
                    cloudflare_clef_rest=cloudflare_clef_rest,
                    microsoft_decisions=microsoft_decisions,
                )
            )
            if decoded is not None and decoded.ok and _required_native_confidence:
                confirmed = {
                    outcome.id
                    for outcome in decoded.projection.outcomes
                    if isinstance(outcome, AnsweredQuestion)
                    and outcome.answer.confidence.source == "native"
                    and outcome.answer.confidence.native_value is not None
                }
                missing = next(
                    (question_id for question_id in _required_native_confidence if question_id not in confirmed), None
                )
                if missing is not None:
                    decoded = DecodedFailure(
                        False,
                        None,
                        DecisionError("nonconformant_response", f'native confidence missing for "{missing}"', tier.id),
                        decoded.tier_id,
                        decoded.request_id,
                        decoded.raw,
                    )
            assessments: tuple[MetricAssessment, ...] | _Absent = ABSENT
            if decoded is not None and decoded.projection is not None:
                target = next(t for t in policy.targets if t.tier_id == tier.id)
                ids, assessments = evaluate_quality(decoded.projection.outcomes, target.quality)
                assert not isinstance(sent, UrimError)
                decoded = decode_decision_reply(
                    c.compiled.request,
                    tier,
                    sent,
                    unavailable_sentinel=unavailable_sentinel,
                    policy_rejected_ids=ids,
                    gemini_decisions=gemini_decisions,
                    cloudflare_clef_rest=cloudflare_clef_rest,
                    microsoft_decisions=microsoft_decisions,
                )
            error = (
                (_data(sent) if isinstance(sent, UrimError) else None)
                if decoded is None
                else None
                if decoded.ok
                else decoded.error
            )
            rid = (sent.request_id if isinstance(sent, UrimError) else None) if decoded is None else decoded.request_id
            if rid is not None:
                request_ids[tier.id] = rid
            projection = ABSENT if decoded is None or decoded.projection is None else decoded.projection
            record_attempt(
                DecisionAttempt(
                    tier.id,
                    "ok" if error is None else error.type,
                    latency_ms,
                    assessments,
                    projection,
                    ABSENT if error is None else error,
                    c.compiled.capability,
                    cost=ABSENT
                    if cost_policy is None or quote is None
                    else cost_trace(cost_policy, quote, before, dispatch_started),
                    timing=DecisionTiming(
                        allocation,
                        remaining,
                        effective,
                        (("attempt" if allocation_binds else "total") if deadline_spent else "transport")
                        if error is not None and error.type == "timeout"
                        else None,
                        dispatch_started,
                    ),
                ),
                index,
            )
            if decoded is not None and decoded.projection is not None:
                rejected = (tier, decoded)
                last = finish(
                    build_decision_result(
                        d=result_definition,
                        contract_hash=contract_hash,
                        tier=tier,
                        decoded=decoded,
                        cuts={},
                        attempts=attempts,
                        request_ids=request_ids,
                        at=at,
                    )
                )
            else:
                assert error is not None
                last = fail(error)
            if last.ok:
                return last
            if error is None or not continues(error):
                return last
            if observe is not None:
                next_fallback = (index, error.type)
        if last is not None and not last.ok and last.error.type == "budget":
            return last
        if last is not None and not last.ok and last.error.type == "acceptance_failed" and rejected is not None:
            tier, decoded = rejected
            return finish(
                build_decision_result(
                    d=result_definition,
                    contract_hash=contract_hash,
                    tier=tier,
                    decoded=decoded,
                    cuts={},
                    attempts=attempts,
                    request_ids=request_ids,
                    at=at,
                )
            )
        return fail(
            DecisionError(
                "invalid_definition" if last is None else "all_tiers_failed",
                "no compatible tier" if last is None else "configured tiers exhausted",
            )
        )


def create_policy_client(
    *,
    adapters: Sequence[DecisionAdapter],
    env: Mapping[str, str] | None = None,
    credentials: Mapping[str, str] | None = None,
    mode: Literal["dev", "prod"] = "dev",
    hook_ids: HookIds | None = None,
    registrations: Sequence[PolicyBoundRegistration] = (),
    now: Callable[[], float] | None = None,
    http: Any = None,
    deadline_ms: float | None = None,
    on_settled: Callable[[SettledDecision], Awaitable[None] | None] | None = None,
    on_hook_error: Callable[[BaseException, SettledDecision], None] | None = None,
) -> PolicyClient:
    return PolicyClient(
        adapters=adapters,
        env=env,
        credentials=credentials,
        mode=mode,
        hook_ids=hook_ids,
        registrations=registrations,
        now=now,
        http=http,
        deadline_ms=deadline_ms,
        on_settled=on_settled,
        on_hook_error=on_hook_error,
    )
