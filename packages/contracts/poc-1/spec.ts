/** Type-only view of the implemented response boundary. Cases/rationales remain independent data. */
export type {
  JsonV2 as Json, RequestV2 as Request,
  ConfidenceV2 as Confidence, DistributionV2 as Distribution, AnswerV2 as Answer,
  QuestionOutcome, ProjectionV2 as Projection, DecisionEnvelope, DecisionResult,
} from "../../urim-ts/src/decision-types.ts";
export type { Question, QuestionOption } from "../../urim-ts/src/question.ts";
