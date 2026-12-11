"""Opt-in portable response data. Snake_case attributes map only through boundary.py."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any, Literal

from .errors import ErrorType, FallbackValue, Issue
from .question import Question
from .types import ABSENT, Camp, ContractRef, Cut, EnvelopeTier, PriceTable, PriceTableRef, _Absent


@dataclass(frozen=True)
class RequestV2:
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
class CompiledWireV2:
    tier_id: str
    camp: Camp
    path: str
    body: Any
    url: str
    headers: Mapping[str, str]


@dataclass(frozen=True)
class CapabilityRefV2:
    id: str
    revision: str
    digest: str


@dataclass(frozen=True)
class CompiledRequestV2:
    request: RequestV2
    wire: CompiledWireV2
    capability: CapabilityRefV2
    api_version: str | None


@dataclass(frozen=True)
class ConfidenceV2:
    value: float | None
    source: Literal["native", "urim_derived"] | None
    formula: Literal["provider_unspecified", "binary_margin_v1"] | None
    native_value: float | None


@dataclass(frozen=True)
class ProbabilityV2:
    option_id: str
    probability: float


@dataclass(frozen=True)
class BinaryAnswerV2:
    kind: Literal["binary"]
    native_value: float
    selected_option_id: Literal["yes", "no"]
    confidence: ConfidenceV2
    distribution: None


@dataclass(frozen=True)
class ChoiceAnswerV2:
    kind: Literal["choice"]
    native_value: str
    selected_option_id: str
    confidence: ConfidenceV2
    distribution: tuple[ProbabilityV2, ...] | None


@dataclass(frozen=True)
class OrdinalAnswerV2:
    kind: Literal["ordinal"]
    native_value: float
    selected_option_id: str | None
    confidence: ConfidenceV2
    distribution: tuple[ProbabilityV2, ...] | None


AnswerV2 = BinaryAnswerV2 | ChoiceAnswerV2 | OrdinalAnswerV2


@dataclass(frozen=True)
class AnsweredV2:
    id: str
    status: Literal["answered"]
    answer: AnswerV2


@dataclass(frozen=True)
class RefusedV2:
    id: str
    status: Literal["refused"]
    reason: str | None


@dataclass(frozen=True)
class AbstainedV2:
    id: str
    status: Literal["abstained"]
    reason: Literal["quality_threshold"]
    answer: AnswerV2


QuestionOutcome = AnsweredV2 | RefusedV2 | AbstainedV2


@dataclass(frozen=True)
class AcceptanceV2:
    mode: Literal["strict", "partial"]
    status: Literal["accepted", "partial", "rejected"]


@dataclass(frozen=True)
class ModelIdentityV2:
    requested: str
    returned: str | None
    resolved: str | None


@dataclass(frozen=True)
class TokenCountsV2:
    input_tokens: int | None
    output_tokens: int | None


@dataclass(frozen=True)
class ProjectionV2:
    acceptance: AcceptanceV2
    outcomes: tuple[QuestionOutcome, ...]
    model_identity: ModelIdentityV2
    usage: TokenCountsV2


@dataclass(frozen=True)
class CostV2:
    amount: float
    currency: str
    source: Literal["provider", "estimated"]
    price_table: PriceTableRef | _Absent = ABSENT


@dataclass(frozen=True)
class UsageV2:
    input_tokens: int | None
    output_tokens: int | None
    cost: CostV2 | None


@dataclass(frozen=True)
class DecisionEnvelope:
    envelope: Literal["urim/2"]
    contract: ContractRef
    tier: EnvelopeTier
    acceptance: AcceptanceV2
    outcomes: tuple[QuestionOutcome, ...]
    model_identity: ModelIdentityV2
    thresholds: Mapping[str, Cut]
    fallback: FallbackV2 | None
    attempts: tuple[AttemptV2, ...]
    usage: UsageV2
    request_ids: Mapping[str, str]
    at: str
    raw: Any = ABSENT


V2ErrorType = ErrorType | Literal["acceptance_failed"]


@dataclass(frozen=True)
class ErrorV2:
    type: V2ErrorType
    message: str
    tier: str | _Absent = ABSENT
    request_id: str | _Absent = ABSENT
    status: int | _Absent = ABSENT
    retry_after_ms: float | _Absent = ABSENT
    issues: tuple[Issue, ...] | _Absent = ABSENT


@dataclass(frozen=True)
class DecodedSuccessV2:
    ok: Literal[True]
    projection: ProjectionV2
    error: None
    tier_id: str
    request_id: str | None
    raw: Any = ABSENT


@dataclass(frozen=True)
class DecodedFailureV2:
    ok: Literal[False]
    projection: ProjectionV2 | None
    error: ErrorV2
    tier_id: str
    request_id: str | None
    raw: Any = ABSENT


DecodedReplyV2 = DecodedSuccessV2 | DecodedFailureV2


@dataclass(frozen=True)
class RoutingSkipV2:
    tier_id: str
    reason: Literal["unsupported"]
    message: str | _Absent = ABSENT


@dataclass(frozen=True)
class RoutingTraceV2:
    rule_id: str | None
    primary_tier_id: str | None
    skipped: tuple[RoutingSkipV2, ...]


@dataclass(frozen=True)
class SuccessV2:
    ok: Literal[True]
    envelope: DecisionEnvelope
    error: None
    attempts: tuple[AttemptV2, ...]
    routing: RoutingTraceV2 | _Absent = ABSENT


@dataclass(frozen=True)
class FailureV2:
    ok: Literal[False]
    envelope: DecisionEnvelope | None
    error: ErrorV2
    attempts: tuple[AttemptV2, ...]
    routing: RoutingTraceV2 | _Absent = ABSENT


DecisionResult = SuccessV2 | FailureV2


@dataclass(frozen=True)
class CompileSuccessV2:
    ok: Literal[True]
    compiled: CompiledRequestV2
    error: None


@dataclass(frozen=True)
class CompileFailureV2:
    ok: Literal[False]
    compiled: None
    error: ErrorV2


CompileResultV2 = CompileSuccessV2 | CompileFailureV2


@dataclass(frozen=True)
class MetricCutoffV2:
    question_id: str
    metric: Literal["native_confidence", "binary_margin_v1"]
    cutoff: float | None


@dataclass(frozen=True)
class MetricAssessmentV2(MetricCutoffV2):
    value: float | None
    passes: bool
    reason: Literal["no_cutoff", "passed", "below_cutoff", "metric_unavailable"]


@dataclass(frozen=True)
class AttemptV2:
    tier: str
    outcome: ErrorType | Literal["ok", "skipped_budget", "acceptance_failed", "skipped_unsupported"]
    latency_ms: float
    assessments: tuple[MetricAssessmentV2, ...] | _Absent = ABSENT
    projection: ProjectionV2 | _Absent = ABSENT
    error: ErrorV2 | _Absent = ABSENT
    capability: CapabilityRefV2 | _Absent = ABSENT
    cost: CostTraceV2 | _Absent = ABSENT
    timing: TimingV2 | _Absent = ABSENT


@dataclass(frozen=True)
class FallbackV2:
    from_: str
    reason: ErrorType | Literal["acceptance_failed", "unsupported"]
    attempts: int


@dataclass(frozen=True)
class CostPolicyV2:
    mode: Literal["per_attempt_estimate", "total_estimated_exposure"]
    max_cost: float
    currency: str
    prices: PriceTable | None = None


@dataclass(frozen=True)
class CostEstimateV2:
    estimate: str | None
    source: Literal["per_call", "estimated_pre_call"] | None
    reason: Literal["missing_price", "currency_mismatch", "unknown_input_price"] | None
    price_table: PriceTableRef | None
    price_source: str | None
    input_bytes: int | None


@dataclass(frozen=True)
class CostTraceV2(CostEstimateV2):
    mode: Literal["per_attempt_estimate", "total_estimated_exposure"]
    currency: str
    limit: str
    reserved_before: str
    reserved_after: str
    unknown_before: int
    unknown_after: int
    billing: Literal["unknown", "not_dispatched"]


@dataclass(frozen=True)
class TimingV2:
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
    cost: CostTraceV2 | _Absent = ABSENT
    on_failure: tuple[FailureBranch, ...] | _Absent = ABSENT
    error: ErrorV2 | _Absent = ABSENT


@dataclass(frozen=True)
class FailureBranch:
    reason: FallbackValue
    steps: tuple[PlanStep, ...]


@dataclass(frozen=True)
class ExecutionPlanSuccessV2:
    ok: Literal[True]
    contract: str
    deadline_ms: float | None
    assumption: Literal["all_reached_attempts_fall_back", "conditional_on_attempt_failure"]
    steps: tuple[PlanStep, ...]
    routing: RoutingTraceV2 | _Absent = ABSENT


@dataclass(frozen=True)
class ExecutionPlanFailureV2:
    ok: Literal[False]
    error: ErrorV2
    routing: RoutingTraceV2 | _Absent = ABSENT


ExecutionPlan = ExecutionPlanSuccessV2 | ExecutionPlanFailureV2
