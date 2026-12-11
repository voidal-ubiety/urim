"""urim (Python port). Same canonical JSON, hashes and envelope as the TypeScript port."""

from .answer import QuestionAnswer, read_answer
from .camps import decode_reply, encode_request, request_id_of
from .canonical import canonicalize, sha256
from .classify import classify_reply, classify_vendor_reply
from .client import Client, create_client
from .cuts import resolve_cuts
from .decision_definition import CompactTier, DefinitionV2, OrderedDefinition, define_decision_v2

# Explicit opt-in response boundary; existing client methods remain urim/1.
from .decision_flow import DecisionFlow, FlowBranch, FlowPlan, FlowResult, FlowStep, define_decision_flow
from .decision_types import (
    AttemptV2,
    CapabilityProfile,
    CompiledRequestV2,
    CompileResultV2,
    CostEstimateV2,
    CostPolicyV2,
    CostTraceV2,
    DecisionEnvelope,
    DecisionResult,
    ExecutionPlan,
    FailureBranch,
    FallbackV2,
    MetricAssessmentV2,
    MetricCutoffV2,
    PlanStep,
    QuestionOutcome,
    RequestV2,
    TimingV2,
)
from .define import choice, define_decision, noul, score, threshold, tier
from .descriptors import DESCRIPTORS, GENERIC_ERRORS, Provider, descriptor_for, model_spec_for
from .emit import emit
from .envelope import build_envelope
from .envelope_read import read_envelope
from .envelope_reader import read_decision_envelope
from .errors import FAILOVER_TYPES, ErrorCode, FailureReason, Issue, UrimError
from .execution import AdapterV2, ClientV2, RegistrationV2, SettledV2, create_client_v2
from .execution_lock import (
    AdapterRevisionV2,
    EmittedV2,
    ExecutionLock,
    HookIds,
    RuntimeBindingsV2,
    create_execution_lock,
    emit_v2,
    parse_execution_lock,
    serialize_execution_lock,
    validate_execution_lock,
)
from .fit import estimate_fit_cost, parse_cases, run_fit
from .lock import parse_lock, serialize_lock
from .ordered_client import UrimClient, UrimRegistration
from .plan import estimate_input_tokens, explain, next_step, plan_attempts
from .quality import evaluate_quality_v2
from .question import (
    BinaryCriteria,
    BinaryQuestion,
    ChoiceQuestion,
    OrdinalQuestion,
    Question,
    QuestionOption,
)
from .request import compile_request_v2
from .response import build_result_v2, decode_reply_v2
from .routing import RoutingFallback, RoutingPolicy, RoutingRule, RoutingSelection, RoutingTarget
from .schema import json_schema_adapter, pydantic_schema
from .types import CONFIDENCE_RULE, Objective
from .vocabulary import (
    AbstentionReason,
    AcceptanceMode,
    AcceptanceStatus,
    AssessmentReason,
    AttemptOutcome,
    BillingStatus,
    CapabilityProfileVersion,
    CapabilitySupport,
    ClientMode,
    ConfidenceFormulaV2,
    ConfidenceOrigin,
    CostEstimateReason,
    CostEstimateSource,
    CostMode,
    CutSource,
    FallbackDisposition,
    LegacyConfidenceFormula,
    LegacyQuestionType,
    LegacySettlementOutcome,
    NativeCamp,
    OutcomeStatus,
    PlanAction,
    QualityMetric,
    QuestionKind,
    ReportedCostSource,
    RequestAdapterRevision,
    TierRole,
    TimeoutScope,
)

__all__ = [
    "CONFIDENCE_RULE",
    "DESCRIPTORS",
    "FAILOVER_TYPES",
    "GENERIC_ERRORS",
    "Client",
    "ErrorCode",
    "FailureReason",
    "Issue",
    "Objective",
    "UrimError",
    "build_envelope",
    "canonicalize",
    "choice",
    "classify_reply",
    "classify_vendor_reply",
    "create_client",
    "decode_reply",
    "define_decision",
    "descriptor_for",
    "emit",
    "encode_request",
    "estimate_fit_cost",
    "estimate_input_tokens",
    "explain",
    "json_schema_adapter",
    "model_spec_for",
    "next_step",
    "noul",
    "parse_cases",
    "parse_lock",
    "plan_attempts",
    "pydantic_schema",
    "read_envelope",
    "request_id_of",
    "resolve_cuts",
    "run_fit",
    "score",
    "serialize_lock",
    "sha256",
    "threshold",
    "tier",
]

__all__ += [
    "CapabilityProfile",
    "CompileResultV2",
    "CompiledRequestV2",
    "DecisionEnvelope",
    "DefinitionV2",
    "RequestV2",
    "build_result_v2",
    "compile_request_v2",
    "decode_reply_v2",
    "define_decision_v2",
    "read_decision_envelope",
]


__all__ += [
    "AdapterV2",
    "AttemptV2",
    "ClientV2",
    "CostEstimateV2",
    "CostPolicyV2",
    "CostTraceV2",
    "FallbackV2",
    "MetricAssessmentV2",
    "MetricCutoffV2",
    "RoutingTarget",
    "SettledV2",
    "TimingV2",
    "create_client_v2",
    "evaluate_quality_v2",
]


__all__ += [
    "AdapterRevisionV2",
    "EmittedV2",
    "ExecutionLock",
    "HookIds",
    "RegistrationV2",
    "RuntimeBindingsV2",
    "create_execution_lock",
    "emit_v2",
    "parse_execution_lock",
    "serialize_execution_lock",
    "validate_execution_lock",
]

__all__ += [
    "AbstentionReason",
    "AcceptanceMode",
    "AcceptanceStatus",
    "AssessmentReason",
    "AttemptOutcome",
    "BillingStatus",
    "CapabilityProfileVersion",
    "CapabilitySupport",
    "ClientMode",
    "CompactTier",
    "ConfidenceFormulaV2",
    "ConfidenceOrigin",
    "CostEstimateReason",
    "CostEstimateSource",
    "CostMode",
    "CutSource",
    "FallbackDisposition",
    "LegacyConfidenceFormula",
    "LegacyQuestionType",
    "LegacySettlementOutcome",
    "NativeCamp",
    "OrderedDefinition",
    "OutcomeStatus",
    "PlanAction",
    "Provider",
    "QualityMetric",
    "QuestionKind",
    "ReportedCostSource",
    "RequestAdapterRevision",
    "RoutingFallback",
    "RoutingPolicy",
    "RoutingRule",
    "RoutingSelection",
    "TierRole",
    "TimeoutScope",
    "UrimClient",
    "UrimRegistration",
]

__all__ += ["DecisionResult", "ExecutionPlan", "FailureBranch", "PlanStep", "QuestionOutcome"]

__all__ += [
    "BinaryCriteria",
    "BinaryQuestion",
    "ChoiceQuestion",
    "OrdinalQuestion",
    "Question",
    "QuestionAnswer",
    "QuestionOption",
    "read_answer",
]

__all__ += ["DecisionFlow", "FlowBranch", "FlowPlan", "FlowResult", "FlowStep", "define_decision_flow"]
