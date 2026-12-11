// Public surface. Network adapters are NOT exported here: opt in via the `./adapters` subpath.
export { ErrorCode, FailureReason, UrimError, type ErrorType, type Issue } from "./errors.ts";
export { tier, noul, choice, score, threshold, defineDecision } from "./define.ts";
export { explain, nextStep, estimateInputTokens, type PlanOptions } from "./plan.ts";
export { classifyReply, classifyVendorReply } from "./classify.ts";
export { Provider, DESCRIPTORS, GENERIC_ERRORS, descriptorFor, modelSpecFor, type Descriptor, type AuthSpec, type ModelSpec, type ErrorMap } from "./descriptors.ts";
export { encodeRequest, decodeReply, requestIdOf, type Decoded, type TokenUsage } from "./camps/index.ts";
export { resolveCuts, type CutContext } from "./cuts.ts";
export { buildEnvelope, type EnvelopeParts } from "./envelope.ts";
export { fakeProvider, type Adapter, type FakeProvider, type FakeStep } from "./testing.ts";
export type * from "./types.ts";
export {
  readAnswer, type BinaryCriteria, type BinaryQuestion, type ChoiceQuestion, type OrdinalQuestion,
  type Question, type QuestionAnswer, type QuestionOption,
} from "./question.ts";
export { CONFIDENCE_RULE } from "./types.ts";
export { createClient, missingAdapters, settledRecord, type Client, type ClientDeps, type DecideOptions } from "./client.ts";
export { canonicalize, sha256 } from "./canonical.ts";
export { emit, type Emitted } from "./emit.ts";
export { parseLock, serializeLock, type LockParse } from "./lock.ts";
export { readEnvelope, type EnvelopeRead } from "./envelope-read.ts";
// Explicit opt-in response boundary; existing client methods remain urim/1.
export type * from "./decision-types.ts";
export type { PlanStep } from "./decision-types.ts";
export { decodeReplyV2, buildResultV2, type DecodeOptionsV2, type ResultPartsV2 } from "./response.ts";
export { readDecisionEnvelope, type EnvelopeReadV2 } from "./envelope-reader.ts";
export { defineDecisionV2, type DefinitionV2, type OrderedDefinition, type CompactTier } from "./decision-definition.ts";
export { compileRequestV2, type CompileOptionsV2 } from "./request.ts";
export { createClientV2, type ClientV2, type ClientDepsV2, type SettledV2, type AdapterV2, type DecideOptionsV2 } from './execution.ts';
export { evaluateQualityV2 } from './quality.ts';

export {
  emitV2,
  createExecutionLock,
  serializeExecutionLock,
  parseExecutionLock,
  validateExecutionLock,
  type ExecutionLock,
  type HookIds,
  type RuntimeBindingsV2,
  type EmittedV2,
  type LockParseV2,
} from "./execution-lock.ts";
export type { RegistrationV2 } from "./execution.ts";

export * from "./vocabulary.ts";
export { UrimClient, type UrimClientOptions, type OrderedDecideOptions } from "./ordered-client.ts";
export { RoutingPolicy } from "./routing-policy.ts";
export type { RoutingFallback, RoutingRule, RoutingSelection, RoutingTarget } from "./routing.ts";

export { FlowBranch, defineDecisionFlow, type DecisionFlow, type FlowResult, type FlowPlan, type FlowStep } from "./decision-flow.ts";
