// Authoring, client-scoped routing and checked answers.
export { ErrorCode, FailureReason, UrimError, type ErrorType, type Issue } from "./errors.ts";
export { defineDecision } from "./define.ts";
export * from "./vocabulary.ts";
export { UrimClient, type UrimClientOptions } from "./ordered-client.ts";
export { RoutingPolicy } from "./routing-policy.ts";
export type { RoutingFallback, RoutingRule, RoutingSelection, RoutingTarget } from "./routing.ts";
export type { OrderedDecideOptions } from "./execution.ts";
export {
  Choice,
  Noul,
  Score,
  readAnswer,
  readBoolean,
  type BinaryCriteria,
  type Question,
  type QuestionAnswer,
  type QuestionOption,
} from "./question.ts";
// Keep existing type imports working without a second implementation.
export type { Choice as ChoiceQuestion, Noul as BinaryQuestion, Score as OrdinalQuestion } from "./question.ts";
export {
  FlowBranch,
  defineDecisionFlow,
  type DecisionFlow,
  type FlowResult,
  type FlowPlan,
  type FlowStep,
} from "./decision-flow.ts";
export type * from "./decision-types.ts";
export type { PlanStep } from "./decision-types.ts";
export { readDecisionEnvelope, type DecisionEnvelopeRead } from "./envelope-reader.ts";

// Compilation, per-call policies and production locks. Import HTTP adapters from ./adapters.
export {
  defineResolvedDecision,
  type ResolvedDefinition,
  type OrderedDefinition,
  type CompactTier,
} from "./decision-definition.ts";
export { compileRequest, type CompileOptions } from "./request.ts";
export {
  createPolicyClient,
  type PolicyClient,
  type PolicyClientOptions,
  type SettledDecision,
  type DecisionAdapter,
} from "./execution.ts";
export { evaluateQuality } from "./quality.ts";
export { decodeDecisionReply, buildDecisionResult, type DecisionDecodeOptions, type ResultParts } from "./response.ts";
export {
  emitExecution,
  createExecutionLock,
  serializeExecutionLock,
  parseExecutionLock,
  validateExecutionLock,
  type ExecutionLock,
  type HookIds,
  type RuntimeBindings,
  type EmittedExecution,
  type ExecutionLockParse,
} from "./execution-lock.ts";
export type { PolicyBoundRegistration } from "./execution.ts";
export {
  Provider,
  DESCRIPTORS,
  decisionModels,
  GENERIC_ERRORS,
  descriptorFor,
  modelSpecFor,
  type Descriptor,
  type AuthSpec,
  type ModelSpec,
  type ErrorMap,
} from "./descriptors.ts";
export { fakeProvider, type Adapter, type FakeProvider, type FakeStep } from "./testing.ts";
export { canonicalize, sha256 } from "./canonical.ts";

// Factory clients and retained urim/1 data. PlanStep at the root belongs to ExecutionPlan.
export { tier, noul, choice, score, threshold } from "./define.ts";
export { explain, nextStep, estimateInputTokens, type PlanOptions } from "./plan.ts";
export { classifyReply, classifyVendorReply } from "./classify.ts";
export { encodeRequest, decodeReply, requestIdOf, type Decoded, type TokenUsage } from "./camps/index.ts";
export { resolveCuts, type CutContext } from "./cuts.ts";
export { buildEnvelope, type EnvelopeParts } from "./envelope.ts";
export type * from "./types.ts";
export { CONFIDENCE_RULE } from "./types.ts";
export {
  createClient,
  missingAdapters,
  settledRecord,
  type Client,
  type ClientDeps,
  type DecideOptions,
} from "./client.ts";
export { emit, type Emitted } from "./emit.ts";
export { parseLock, serializeLock, type LockParse } from "./lock.ts";
export { readEnvelope, type EnvelopeRead } from "./envelope-read.ts";
