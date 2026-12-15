"""Opt-in portable response data. Snake_case attributes map only through boundary.py."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any, Literal, overload

from .errors import ErrorType, FallbackValue, Issue
from .question import Question
from .types import ABSENT, Camp, ContractRef, Cut, EnvelopeTier, PriceTable, PriceTableRef, _Absent


@dataclass(frozen=True)
class DecisionRequest:
    family: Literal["systemone", "decisions"]
    model: str
    state: Mapping[str, Any]
    questions: tuple[Question, ...]
    acceptance: Literal["strict", "partial"]
    capture_raw: bool


@dataclass(frozen=True)
class CapabilityProfile:
    id: str
    revision: str
    profile: Literal["urim/poc-1"]
    adapter_revision: Literal["urim/request-1"]
    provider: str
    family: Camp
    model: str
    endpoint: str
    api_version: str | None
    feature_headers: Mapping[str, str]
    support: Literal["supported", "unsupported", "unknown"]
    question_kinds: tuple[Literal["binary", "choice", "ordinal"], ...]
    max_questions: int | None
    max_choice_options: int | None
    max_ordinal_levels: int | None
    sources: tuple[str, ...]
    native_choice_confidence: bool | _Absent = ABSENT


@dataclass(frozen=True)
class CompiledWire:
    tier_id: str
    camp: Camp
    path: str
    body: Any
    url: str
    headers: Mapping[str, str]


@dataclass(frozen=True)
class CapabilityRef:
    id: str
    revision: str
    digest: str


@dataclass(frozen=True)
class CompiledRequest:
    request: DecisionRequest
    wire: CompiledWire
    capability: CapabilityRef
    api_version: str | None


@dataclass(frozen=True)
class DecisionConfidence:
    value: float | None
    source: Literal["native", "urim_derived"] | None
    formula: Literal["provider_unspecified", "binary_margin_v1"] | None
    native_value: float | None


@dataclass(frozen=True)
class Probability:
    option_id: str
    probability: float


@dataclass(frozen=True)
class BinaryAnswer:
    kind: Literal["binary"]
    native_value: float
    selected_option_id: Literal["yes", "no"]
    confidence: DecisionConfidence
    distribution: None


@dataclass(frozen=True)
class ChoiceAnswer:
    kind: Literal["choice"]
    native_value: str
    selected_option_id: str
    confidence: DecisionConfidence
    distribution: tuple[Probability, ...] | None


@dataclass(frozen=True)
class OrdinalAnswer:
    kind: Literal["ordinal"]
    native_value: float
    selected_option_id: str | None
    confidence: DecisionConfidence
    distribution: tuple[Probability, ...] | None


PortableAnswer = BinaryAnswer | ChoiceAnswer | OrdinalAnswer


@dataclass(frozen=True)
class AnsweredQuestion:
    id: str
    status: Literal["answered"]
    answer: PortableAnswer


@dataclass(frozen=True)
class RefusedQuestion:
    id: str
    status: Literal["refused"]
    reason: str | None


@dataclass(frozen=True)
class AbstainedQuestion:
    id: str
    status: Literal["abstained"]
    reason: Literal["quality_threshold"]
    answer: PortableAnswer


QuestionOutcome = AnsweredQuestion | RefusedQuestion | AbstainedQuestion


@dataclass(frozen=True, init=False)
class DecisionAcceptance:
    mode: Literal["strict", "partial"]
    status: Literal["accepted", "partial", "rejected"]

    @overload
    def __init__(self, mode: Literal["strict", "partial"], status: Literal["accepted", "rejected"]) -> None: ...

    @overload
    def __init__(self, mode: Literal["partial"], status: Literal["accepted", "partial", "rejected"]) -> None: ...

    def __init__(self, mode: Literal["strict", "partial"], status: Literal["accepted", "partial", "rejected"]) -> None:
        if mode == "strict" and status == "partial":
            raise ValueError("strict acceptance cannot have partial status")

        object.__setattr__(self, "mode", mode)
        object.__setattr__(self, "status", status)


@dataclass(frozen=True)
class ModelIdentity:
    requested: str
    returned: str | None
    resolved: str | None


@dataclass(frozen=True)
class TokenCounts:
    input_tokens: int | None
    output_tokens: int | None


@dataclass(frozen=True)
class DecisionProjection:
    acceptance: DecisionAcceptance
    outcomes: tuple[QuestionOutcome, ...]
    model_identity: ModelIdentity
    usage: TokenCounts


@dataclass(frozen=True)
class DecisionCost:
    amount: float
    currency: str
    source: Literal["provider", "estimated"]
    price_table: PriceTableRef | _Absent = ABSENT


@dataclass(frozen=True)
class DecisionUsage:
    input_tokens: int | None
    output_tokens: int | None
    cost: DecisionCost | None


@dataclass(frozen=True)
class DecisionEnvelope:
    envelope: Literal["urim/2"]
    contract: ContractRef
    tier: EnvelopeTier
    acceptance: DecisionAcceptance
    outcomes: tuple[QuestionOutcome, ...]
    model_identity: ModelIdentity
    thresholds: Mapping[str, Cut]
    fallback: DecisionFallback | None
    attempts: tuple[DecisionAttempt, ...]
    usage: DecisionUsage
    request_ids: Mapping[str, str]
    at: str
    raw: Any = ABSENT


DecisionErrorType = ErrorType | Literal["acceptance_failed"]


@dataclass(frozen=True)
class DecisionError:
    type: DecisionErrorType
    message: str
    tier: str | _Absent = ABSENT
    request_id: str | _Absent = ABSENT
    status: int | _Absent = ABSENT
    retry_after_ms: float | _Absent = ABSENT
    issues: tuple[Issue, ...] | _Absent = ABSENT


@dataclass(frozen=True)
class DecodedSuccess:
    ok: Literal[True]
    projection: DecisionProjection
    error: None
    tier_id: str
    request_id: str | None
    raw: Any = ABSENT


@dataclass(frozen=True)
class DecodedFailure:
    ok: Literal[False]
    projection: DecisionProjection | None
    error: DecisionError
    tier_id: str
    request_id: str | None
    raw: Any = ABSENT


DecodedReply = DecodedSuccess | DecodedFailure


@dataclass(frozen=True)
class RoutingSkip:
    tier_id: str
    reason: Literal["unsupported"]
    message: str | _Absent = ABSENT


@dataclass(frozen=True)
class RoutingTrace:
    rule_id: str | None
    primary_tier_id: str | None
    skipped: tuple[RoutingSkip, ...]


@dataclass(frozen=True)
class DecisionSuccess:
    ok: Literal[True]
    envelope: DecisionEnvelope
    error: None
    attempts: tuple[DecisionAttempt, ...]
    routing: RoutingTrace | _Absent = ABSENT


@dataclass(frozen=True)
class DecisionFailure:
    ok: Literal[False]
    envelope: DecisionEnvelope | None
    error: DecisionError
    attempts: tuple[DecisionAttempt, ...]
    routing: RoutingTrace | _Absent = ABSENT


DecisionResult = DecisionSuccess | DecisionFailure


@dataclass(frozen=True)
class CompileSuccess:
    ok: Literal[True]
    compiled: CompiledRequest
    error: None


@dataclass(frozen=True)
class CompileFailure:
    ok: Literal[False]
    compiled: None
    error: DecisionError


CompileResult = CompileSuccess | CompileFailure


@dataclass(frozen=True)
class MetricCutoff:
    question_id: str
    metric: Literal["native_confidence", "binary_margin_v1"]
    cutoff: float | None


@dataclass(frozen=True)
class MetricAssessment(MetricCutoff):
    value: float | None
    passes: bool
    reason: Literal["no_cutoff", "passed", "below_cutoff", "metric_unavailable"]


@dataclass(frozen=True)
class DecisionAttempt:
    tier: str
    outcome: ErrorType | Literal["ok", "skipped_budget", "acceptance_failed", "skipped_unsupported"]
    latency_ms: float
    assessments: tuple[MetricAssessment, ...] | _Absent = ABSENT
    projection: DecisionProjection | _Absent = ABSENT
    error: DecisionError | _Absent = ABSENT
    capability: CapabilityRef | _Absent = ABSENT
    cost: CostTrace | _Absent = ABSENT
    timing: DecisionTiming | _Absent = ABSENT


@dataclass(frozen=True)
class DecisionFallback:
    from_: str
    reason: ErrorType | Literal["acceptance_failed", "unsupported"]
    attempts: int


@dataclass(frozen=True)
class CostPolicy:
    mode: Literal["per_attempt_estimate", "total_estimated_exposure"]
    max_cost: float
    currency: str
    prices: PriceTable | None = None


@dataclass(frozen=True)
class DecisionCostEstimate:
    estimate: str | None
    source: Literal["per_call", "estimated_pre_call"] | None
    reason: Literal["missing_price", "currency_mismatch", "unknown_input_price"] | None
    price_table: PriceTableRef | None
    price_source: str | None
    input_bytes: int | None


@dataclass(frozen=True)
class CostTrace(DecisionCostEstimate):
    mode: Literal["per_attempt_estimate", "total_estimated_exposure"]
    currency: str
    limit: str
    reserved_before: str
    reserved_after: str
    unknown_before: int
    unknown_after: int
    billing: Literal["unknown", "not_dispatched"]


@dataclass(frozen=True)
class DecisionTiming:
    allocation_ms: float | None
    total_remaining_ms: float | None
    effective_timeout_ms: float | None
    timeout_scope: Literal["attempt", "total", "transport"] | None
    dispatch_started: bool


@dataclass(frozen=True)
class PlanStep:
    tier: str
    action: Literal["call", "skip_budget", "stop_budget", "skip_unsupported"]
    timeout_ms: float | None
    cost: CostTrace | _Absent = ABSENT
    on_failure: tuple[FailureBranch, ...] | _Absent = ABSENT
    error: DecisionError | _Absent = ABSENT


@dataclass(frozen=True)
class FailureBranch:
    reason: FallbackValue
    steps: tuple[PlanStep, ...]


@dataclass(frozen=True)
class ExecutionPlanSuccess:
    ok: Literal[True]
    contract: str
    deadline_ms: float | None
    assumption: Literal["all_reached_attempts_fall_back", "conditional_on_attempt_failure"]
    steps: tuple[PlanStep, ...]
    routing: RoutingTrace | _Absent = ABSENT


@dataclass(frozen=True)
class ExecutionPlanFailure:
    ok: Literal[False]
    error: DecisionError
    routing: RoutingTrace | _Absent = ABSENT


ExecutionPlan = ExecutionPlanSuccess | ExecutionPlanFailure
