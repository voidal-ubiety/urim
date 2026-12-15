/** Synthetic cases are authored separately from the SDK and checked against its public contracts. */
import type { DecisionProjection, DecisionRequest } from "../../urim-ts/src/decision-types.ts";

type ObjectData = Record<string, unknown>;
export type ContractCase = {
  id: string;
  rationale: string;
  sources: string[];
  request: DecisionRequest;
  condition?: string;
  policyRejectedIds?: string[];
  nativeReply?: { body: ObjectData; bodyText?: string };
  expected:
    | { kind: "request"; wire: { path: string; body: ObjectData } }
    | {
        kind: "result";
        projection: DecisionProjection;
        raw?: unknown;
      }
    | {
        kind: "error";
        type: string;
        reason: string;
      };
  witness?: {
    rule: string;
    path: string[];
    expected?: unknown;
  };
};

export type ContractCorpus = {
  profile: string;
  evidenceKind: string;
  cases: ContractCase[];
};
