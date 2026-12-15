"""Named values for closed SDK vocabularies. Wire values also remain valid."""

from enum import StrEnum


class QuestionKind(StrEnum):
    BINARY = "binary"
    CHOICE = "choice"
    ORDINAL = "ordinal"
    NOUL = BINARY
    SCORE = ORDINAL


class OutcomeStatus(StrEnum):
    ANSWERED = "answered"
    REFUSED = "refused"
    ABSTAINED = "abstained"


class AcceptanceMode(StrEnum):
    STRICT = "strict"
    PARTIAL = "partial"


class AcceptanceStatus(StrEnum):
    ACCEPTED = "accepted"
    PARTIAL = "partial"
    REJECTED = "rejected"


class CapabilityProfileVersion(StrEnum):
    """Version tags used in a scoped capability profile."""

    POC_1 = "urim/poc-1"


class RequestAdapterRevision(StrEnum):
    REQUEST_1 = "urim/request-1"


class CapabilitySupport(StrEnum):
    SUPPORTED = "supported"
    UNSUPPORTED = "unsupported"
    UNKNOWN = "unknown"


class CostMode(StrEnum):
    PER_ATTEMPT_ESTIMATE = "per_attempt_estimate"
    TOTAL_ESTIMATED_EXPOSURE = "total_estimated_exposure"


class QualityMetric(StrEnum):
    NATIVE_CONFIDENCE = "native_confidence"
    BINARY_MARGIN_V1 = "binary_margin_v1"


class ClientMode(StrEnum):
    DEV = "dev"
    PROD = "prod"


class NativeCamp(StrEnum):
    SYSTEMONE = "systemone"
    DECISIONS = "decisions"


class LegacyQuestionType(StrEnum):
    NOUL = "noul"
    CHOICE = "choice"
    SCORE = "score"


class ConfidenceOrigin(StrEnum):
    NATIVE = "native"
    URIM_DERIVED = "urim_derived"


class DecisionConfidenceFormula(StrEnum):
    PROVIDER_UNSPECIFIED = "provider_unspecified"
    BINARY_MARGIN_V1 = "binary_margin_v1"


class CostEstimateSource(StrEnum):
    PER_CALL = "per_call"
    ESTIMATED_PRE_CALL = "estimated_pre_call"


class CutSource(StrEnum):
    LOCK = "lock"
    DEFAULT = "default"
    NONE = "none"


class ReportedCostSource(StrEnum):
    PROVIDER = "provider"
    ESTIMATED = "estimated"


class TierRole(StrEnum):
    PRIMARY = "primary"
    FALLBACK = "fallback"


class AssessmentReason(StrEnum):
    NO_CUTOFF = "no_cutoff"
    PASSED = "passed"
    BELOW_CUTOFF = "below_cutoff"
    METRIC_UNAVAILABLE = "metric_unavailable"


class CostEstimateReason(StrEnum):
    MISSING_PRICE = "missing_price"
    CURRENCY_MISMATCH = "currency_mismatch"
    UNKNOWN_INPUT_PRICE = "unknown_input_price"


class BillingStatus(StrEnum):
    UNKNOWN = "unknown"
    NOT_DISPATCHED = "not_dispatched"


class TimeoutScope(StrEnum):
    ATTEMPT = "attempt"
    TOTAL = "total"
    TRANSPORT = "transport"


class PlanAction(StrEnum):
    CALL = "call"
    SKIP = "skip"
    SKIP_BUDGET = "skip_budget"
    STOP_BUDGET = "stop_budget"
    SKIP_UNSUPPORTED = "skip_unsupported"


class AttemptOutcome(StrEnum):
    OK = "ok"
    SKIPPED_BUDGET = "skipped_budget"
    ACCEPTANCE_FAILED = "acceptance_failed"
    SKIPPED_UNSUPPORTED = "skipped_unsupported"


class FallbackDisposition(StrEnum):
    UNSUPPORTED = "unsupported"


class AbstentionReason(StrEnum):
    QUALITY_THRESHOLD = "quality_threshold"


class LegacySettlementOutcome(StrEnum):
    OK = "ok"
    INTERPRET_FAILED = "interpret_failed"
    ABSTAIN = "abstain"


class LegacyConfidenceFormula(StrEnum):
    SYSTEMONE_NORMALIZED = "systemone_normalized"
    VENDOR_UNSPECIFIED = "vendor_unspecified"
