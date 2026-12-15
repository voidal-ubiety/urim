// Named values for closed SDK vocabularies. Wire values also remain valid.

const kinds = {
  Binary: "binary",
  Choice: "choice",
  Ordinal: "ordinal",
  Noul: "binary",
  Score: "ordinal",
} as const;

// Existing capability profiles enumerate exactly three distinct portable kinds.
Object.defineProperties(kinds, {
  Noul: { enumerable: false },
  Score: { enumerable: false },
});
export const QuestionKind = Object.freeze(kinds);

export const OutcomeStatus = Object.freeze({
  Answered: "answered",
  Refused: "refused",
  Abstained: "abstained",
} as const);

export const AcceptanceMode = Object.freeze({
  Strict: "strict",
  Partial: "partial",
} as const);

export const AcceptanceStatus = Object.freeze({
  Accepted: "accepted",
  Partial: "partial",
  Rejected: "rejected",
} as const);

/** Version tags used in a scoped capability profile. */
export const CapabilityProfileVersion = Object.freeze({
  Poc1: "urim/poc-1",
} as const);

export const RequestAdapterRevision = Object.freeze({
  Request1: "urim/request-1",
} as const);

export const CapabilitySupport = Object.freeze({
  Supported: "supported",
  Unsupported: "unsupported",
  Unknown: "unknown",
} as const);

export const CostMode = Object.freeze({
  PerAttemptEstimate: "per_attempt_estimate",
  TotalEstimatedExposure: "total_estimated_exposure",
} as const);

export const QualityMetric = Object.freeze({
  NativeConfidence: "native_confidence",
  BinaryMarginV1: "binary_margin_v1",
} as const);

export const ClientMode = Object.freeze({
  Dev: "dev",
  Prod: "prod",
} as const);

export const NativeCamp = Object.freeze({
  Systemone: "systemone",
  Decisions: "decisions",
} as const);

export const LegacyQuestionType = Object.freeze({
  Noul: "noul",
  Choice: "choice",
  Score: "score",
} as const);

export const ConfidenceOrigin = Object.freeze({
  Native: "native",
  UrimDerived: "urim_derived",
} as const);

export const DecisionConfidenceFormula = Object.freeze({
  ProviderUnspecified: "provider_unspecified",
  BinaryMarginV1: "binary_margin_v1",
} as const);

export const CostEstimateSource = Object.freeze({
  PerCall: "per_call",
  EstimatedPreCall: "estimated_pre_call",
} as const);

export const CutSource = Object.freeze({
  Lock: "lock",
  Default: "default",
  None: "none",
} as const);

export const ReportedCostSource = Object.freeze({
  Provider: "provider",
  Estimated: "estimated",
} as const);

export const TierRole = Object.freeze({
  Primary: "primary",
  Fallback: "fallback",
} as const);

export const AssessmentReason = Object.freeze({
  NoCutoff: "no_cutoff",
  Passed: "passed",
  BelowCutoff: "below_cutoff",
  MetricUnavailable: "metric_unavailable",
} as const);

export const CostEstimateReason = Object.freeze({
  MissingPrice: "missing_price",
  CurrencyMismatch: "currency_mismatch",
  UnknownInputPrice: "unknown_input_price",
} as const);

export const BillingStatus = Object.freeze({
  Unknown: "unknown",
  NotDispatched: "not_dispatched",
} as const);

export const TimeoutScope = Object.freeze({
  Attempt: "attempt",
  Total: "total",
  Transport: "transport",
} as const);

export const PlanAction = Object.freeze({
  Call: "call",
  Skip: "skip",
  SkipBudget: "skip_budget",
  StopBudget: "stop_budget",
  SkipUnsupported: "skip_unsupported",
} as const);

export const AttemptOutcome = Object.freeze({
  Ok: "ok",
  SkippedBudget: "skipped_budget",
  AcceptanceFailed: "acceptance_failed",
  SkippedUnsupported: "skipped_unsupported",
} as const);

export const FallbackDisposition = Object.freeze({
  Unsupported: "unsupported",
} as const);

export const AbstentionReason = Object.freeze({
  QualityThreshold: "quality_threshold",
} as const);

export const LegacySettlementOutcome = Object.freeze({
  Ok: "ok",
  InterpretFailed: "interpret_failed",
  Abstain: "abstain",
} as const);

export const LegacyConfidenceFormula = Object.freeze({
  SystemoneNormalized: "systemone_normalized",
  VendorUnspecified: "vendor_unspecified",
} as const);
