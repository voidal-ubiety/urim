// Runtime names are plain strings in JSON and in existing locks.
const legacyFallback = {
  Timeout: "timeout",
  ProviderUnavailable: "provider_unavailable",
  RateLimited: "rate_limited",
  QuotaExceeded: "quota_exceeded",
  NonconformantResponse: "nonconformant_response",
  Budget: "budget",
} as const;

/** Reasons an ordered decision policy can explicitly route to another tier. */
export const FailureReason = Object.freeze({
  ...legacyFallback,
  AcceptanceFailed: "acceptance_failed",
} as const);
export type FailureReason = (typeof FailureReason)[keyof typeof FailureReason];

/** All codes reported by the decision clients, including terminal errors. */
export const ErrorCode = Object.freeze({
  ...FailureReason,
  InvalidInput: "invalid_input",
  InvalidDefinition: "invalid_definition",
  LockViolation: "lock_violation",
  Auth: "auth",
  InvalidRequest: "invalid_request",
  Refused: "refused",
  LimitExceeded: "limit_exceeded",
  Cancelled: "cancelled",
  AllTiersFailed: "all_tiers_failed",
  Internal: "internal",
} as const);
export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];
export type ErrorType = Exclude<ErrorCode, typeof ErrorCode.AcceptanceFailed>;

/** The urim/1 failover contract predates ordered acceptance. */
export const FAILOVER_TYPES: ReadonlySet<ErrorType> = new Set(Object.values(legacyFallback));

const failureReasons: ReadonlySet<unknown> = new Set(Object.values(FailureReason));

export function isFailureReason(code: unknown): code is FailureReason {
  return failureReasons.has(code);
}

export type Issue = { readonly path: string; readonly message: string };

type Details = {
  readonly cause?: unknown;
  readonly tier?: string;
  readonly status?: number;
  readonly requestId?: string;
  readonly retryAfterMs?: number;
  readonly issues?: readonly Issue[];
};

export class UrimError extends Error {
  readonly type: ErrorType;
  readonly retryable: boolean;
  readonly tier: string | undefined;
  readonly status: number | undefined;
  readonly requestId: string | undefined;
  /** From Retry-After when the vendor sent one; Urim never sleeps on it, it is information for the caller. */
  readonly retryAfterMs: number | undefined;
  readonly issues: readonly Issue[] | undefined;

  constructor(type: ErrorType, message: string, details: Details = {}) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause });
    this.name = "UrimError";
    this.type = type;
    this.retryable = FAILOVER_TYPES.has(type);
    this.tier = details.tier;
    this.status = details.status;
    this.requestId = details.requestId;
    this.retryAfterMs = details.retryAfterMs;
    this.issues = details.issues === undefined ? undefined : Object.freeze([...details.issues]);
    Object.freeze(this);
  }
}

export const invalidDefinition = (issues: readonly Issue[]): UrimError =>
  new UrimError("invalid_definition", issues.map((i) => `${i.path}: ${i.message}`).join("; "), { issues });
