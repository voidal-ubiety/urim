/** Opt-in portable response types. RequestV2 is a compiled view, not an authoring/dispatch API. */
import type { Attempt, Camp, Envelope, WireRequest, PriceTable } from "./types.ts";
import type { Question } from "./question.ts";
import type { ErrorCode, ErrorType, FailureReason, Issue } from "./errors.ts";
import type { CapabilityProfileVersion, RequestAdapterRevision } from "./vocabulary.ts";
export type JsonV2 =
  null | boolean | number | string | readonly JsonV2[] | { readonly [key: string]: JsonV2 };
export type RequestV2 = {
  readonly family: "systemone" | "decisions";
  readonly model: string;
  readonly state: { readonly [key: string]: JsonV2 };
  readonly questions: readonly Question[];
  readonly acceptance: "strict" | "partial";
  readonly captureRaw: boolean;
};
/** Caller-reviewed scoped configuration, never a credential or remote access attestation. */
export type CapabilityProfile = {
  readonly id: string;
  readonly revision: string;
  readonly profile: typeof CapabilityProfileVersion.Poc1;
  readonly adapterRevision: typeof RequestAdapterRevision.Request1;
  readonly provider: string;
  readonly family: Camp;
  readonly model: string;
  readonly endpoint: string;
  readonly apiVersion: string | null;
  readonly featureHeaders: Readonly<Record<string, string>>;
  readonly nativeChoiceConfidence?: boolean;
  readonly support: "supported" | "unsupported" | "unknown";
  readonly questionKinds: readonly Question["kind"][];
  readonly maxQuestions: number | null;
  readonly maxChoiceOptions: number | null;
  readonly maxOrdinalLevels: number | null;
  readonly sources: readonly string[];
};
export type CompiledRequestV2 = {
  readonly request: RequestV2;
  readonly wire: WireRequest & { readonly headers: Readonly<Record<string, string>> };
  readonly capability: {
    readonly id: string;
    readonly revision: string;
    readonly digest: string;
  };
  readonly apiVersion: string | null;
};
export type CompileResultV2 =
  | {
      readonly ok: true;
      readonly compiled: CompiledRequestV2;
      readonly error: null;
    }
  | {
      readonly ok: false;
      readonly compiled: null;
      readonly error: ErrorV2;
    };
export type ConfidenceV2 = {
  readonly value: number | null;
  readonly source: "native" | "urim_derived" | null;
  readonly formula: "provider_unspecified" | "binary_margin_v1" | null;
  readonly nativeValue: number | null;
};
export type DistributionV2 = readonly { readonly optionId: string; readonly probability: number }[];
type AnswerBase = { readonly confidence: ConfidenceV2; readonly distribution: DistributionV2 | null };
export type AnswerV2 =
  | (AnswerBase & {
      readonly kind: "binary";
      readonly nativeValue: number;
      readonly selectedOptionId: "yes" | "no";
      readonly distribution: null;
    })
  | (AnswerBase & {
      readonly kind: "choice";
      readonly nativeValue: string;
      readonly selectedOptionId: string;
    })
  | (AnswerBase & {
      readonly kind: "ordinal";
      readonly nativeValue: number;
      readonly selectedOptionId: string | null;
    });
export type QuestionOutcome =
  | {
      readonly id: string;
      readonly status: "answered";
      readonly answer: AnswerV2;
    }
  | {
      readonly id: string;
      readonly status: "refused";
      readonly reason: string | null;
    }
  | {
      readonly id: string;
      readonly status: "abstained";
      readonly reason: "quality_threshold";
      readonly answer: AnswerV2;
    };
export type AcceptanceV2 =
  | { readonly mode: "strict"; readonly status: "accepted" | "rejected" }
  | { readonly mode: "partial"; readonly status: "accepted" | "partial" | "rejected" };
export type ProjectionV2 = {
  readonly acceptance: AcceptanceV2;
  readonly outcomes: readonly QuestionOutcome[];
  readonly modelIdentity: {
    readonly requested: string;
    readonly returned: string | null;
    readonly resolved: string | null;
  };
  readonly usage: { readonly inputTokens: number | null; readonly outputTokens: number | null };
};
export type DecisionEnvelope = Omit<
  Envelope,
  "envelope" | "answers" | "interpretFailed" | "attempts" | "fallback"
> &
  Omit<ProjectionV2, "usage"> & {
    readonly attempts: readonly AttemptV2[];
    readonly fallback: FallbackV2 | null;
    readonly envelope: "urim/2";
  };
/** Portable error data; the existing UrimError class and V1 retry registry are unchanged. */
export type ErrorV2 = {
  readonly type: ErrorCode;
  readonly message: string;
  readonly tier?: string;
  readonly requestId?: string;
  readonly status?: number;
  readonly retryAfterMs?: number;
  readonly issues?: readonly Issue[];
};
type DecodedBase = {
  readonly tierId: string;
  readonly requestId: string | null;
  readonly raw?: unknown;
};
export type DecodedReplyV2 = DecodedBase &
  (
    | {
        readonly ok: true;
        readonly projection: ProjectionV2;
        readonly error: null;
      }
    | {
        readonly ok: false;
        readonly projection: ProjectionV2 | null;
        readonly error: ErrorV2;
      }
  );
export type RoutingTraceV2 = {
  readonly ruleId: string | null;
  readonly primaryTierId: string | null;
  readonly skipped: readonly {
    readonly tierId: string;
    readonly reason: "unsupported";
    readonly message?: string;
  }[];
};
export type DecisionResult = { readonly routing?: RoutingTraceV2 } & (
  | {
      readonly ok: true;
      readonly envelope: DecisionEnvelope & {
        readonly acceptance:
          | { readonly mode: "strict"; readonly status: "accepted" }
          | { readonly mode: "partial"; readonly status: "accepted" | "partial" };
      };
      readonly error: null;
      readonly attempts: readonly AttemptV2[];
    }
  | {
      readonly ok: false;
      readonly envelope:
        | (DecisionEnvelope & {
            readonly acceptance: { readonly mode: RequestV2["acceptance"]; readonly status: "rejected" };
          })
        | null;
      readonly error: ErrorV2;
      readonly attempts: readonly AttemptV2[];
    }
);

/** V2-only execution data; V1 error/retry contracts remain unchanged. */
export type MetricCutoffV2 = {
  readonly questionId: string;
  readonly metric: "native_confidence" | "binary_margin_v1";
  readonly cutoff: number | null;
};
export type MetricAssessmentV2 = MetricCutoffV2 & {
  readonly value: number | null;
  readonly passes: boolean;
  readonly reason: "no_cutoff" | "passed" | "below_cutoff" | "metric_unavailable";
};
export type AttemptV2 = Omit<Attempt, "outcome"> & {
  readonly outcome: Attempt["outcome"] | "acceptance_failed" | "skipped_unsupported";
  readonly assessments?: readonly MetricAssessmentV2[];
  readonly projection?: ProjectionV2;
  readonly error?: ErrorV2;
  readonly cost?: CostTraceV2;
  readonly timing?: TimingV2;
  readonly capability?: CompiledRequestV2["capability"];
};
export type FallbackV2 = {
  readonly from: string;
  readonly reason: ErrorType | "acceptance_failed" | "unsupported";
  readonly attempts: number;
};

/** Amounts are canonical nonnegative decimal strings in major currency units, never provider bill caps. */
export type CostPolicyV2 = {
  readonly mode: "per_attempt_estimate" | "total_estimated_exposure";
  readonly maxCost: number;
  readonly currency: string;
  readonly prices?: PriceTable | null;
};
export type CostEstimateV2 = {
  readonly estimate: string | null;
  readonly source: "per_call" | "estimated_pre_call" | null;
  readonly reason: "missing_price" | "currency_mismatch" | "unknown_input_price" | null;
  readonly priceTable: {
    readonly id: string;
    readonly asOf: string;
    readonly url: string;
  } | null;
  readonly priceSource: string | null;
  readonly inputBytes: number | null;
};
export type CostTraceV2 = CostEstimateV2 & {
  readonly mode: CostPolicyV2["mode"];
  readonly currency: string;
  readonly limit: string;
  readonly reservedBefore: string;
  readonly reservedAfter: string;
  readonly unknownBefore: number;
  readonly unknownAfter: number;
  readonly billing: "unknown" | "not_dispatched";
};
export type TimingV2 = {
  readonly allocationMs: number | null;
  readonly totalRemainingMs: number | null;
  readonly effectiveTimeoutMs: number | null;
  readonly timeoutScope: "attempt" | "total" | "transport" | null;
  readonly dispatchStarted: boolean;
};
export type FailureBranch = { readonly reason: FailureReason; readonly steps: readonly PlanStep[] };
export type PlanStep = {
  readonly tier: string;
  readonly action: "call" | "skip_budget" | "stop_budget" | "skip_unsupported";
  readonly timeoutMs: number | null;
  readonly cost?: CostTraceV2;
  readonly error?: ErrorV2;
  readonly onFailure?: readonly FailureBranch[];
};
export type ExecutionPlan = { readonly routing?: RoutingTraceV2 } & (
  | {
      readonly ok: true;
      readonly contract: string;
      readonly deadlineMs: number | null;
      readonly assumption: "all_reached_attempts_fall_back" | "conditional_on_attempt_failure";
      readonly steps: readonly PlanStep[];
    }
  | { readonly ok: false; readonly error: ErrorV2 }
);
