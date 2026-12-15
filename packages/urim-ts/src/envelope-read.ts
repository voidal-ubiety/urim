/** Recognize historical urim/1 data while preserving extensions and partial tier metadata. */
import type { Issue } from "./errors.ts";
import { isRecord } from "./camps/shared.ts";

type Fields = Readonly<Record<string, unknown>>;
type ArchivedAnswer = Fields & {
  readonly value: string;
  readonly confidence: number | null;
  readonly native: Fields;
  readonly confidenceSource?: "native" | "urim_derived" | null;
  readonly confidenceFormula?: "systemone_normalized" | "vendor_unspecified" | null;
};

type ArchivedEnvelope = Fields & {
  readonly envelope: "urim/1";
  readonly contract: Fields & { readonly id: string; readonly hash: string };
  readonly tier: Fields & { readonly id: string; readonly role: "primary" | "fallback" };
  readonly answers: Readonly<Record<string, ArchivedAnswer>>;
  readonly thresholds: Fields;
  readonly fallback: Fields | null;
  readonly attempts: readonly unknown[];
  readonly usage: Fields;
  readonly requestIds: Fields;
  readonly at: string;
};

export type EnvelopeRead =
  { ok: true; envelope: ArchivedEnvelope } | { ok: false; issues: readonly Issue[] };

function validAnswer(value: unknown): value is ArchivedAnswer {
  if (!isRecord(value) || typeof value.value !== "string" || !isRecord(value.native)) return false;
  if (value.confidence !== null && typeof value.confidence !== "number") return false;

  const { confidenceSource: source, confidenceFormula: formula } = value;
  return (
    (source == null || source === "native" || source === "urim_derived") &&
    (formula == null || formula === "systemone_normalized" || formula === "vendor_unspecified")
  );
}

function checkFrame(v: Fields, issues: Issue[]): v is ArchivedEnvelope {
  function need(path: string, okay: boolean, message: string) {
    if (!okay) issues.push({ path, message });
  }

  const { contract, tier, answers } = v;
  need("envelope", v.envelope === "urim/1", "unsupported envelope version (this reader speaks urim/1)");
  need(
    "contract",
    isRecord(contract) && typeof contract.id === "string" && typeof contract.hash === "string",
    "needs {id, hash}",
  );
  need(
    "tier",
    isRecord(tier) && typeof tier.id === "string" && (tier.role === "primary" || tier.role === "fallback"),
    "needs {id, role}",
  );
  need(
    "answers",
    isRecord(answers) && Object.values(answers).every(validAnswer),
    "each answer needs {value, confidence: number|null, native} " +
      "an optional confidenceSource: native|urim_derived|null and " +
      "an optional confidenceFormula: systemone_normalized|vendor_unspecified|null",
  );
  need("thresholds", isRecord(v["thresholds"]), "must be an object");
  need("fallback", v["fallback"] === null || isRecord(v["fallback"]), "must be null or an object");
  need("attempts", Array.isArray(v["attempts"]), "must be an array");
  need("usage", isRecord(v["usage"]), "must be an object");
  need("requestIds", isRecord(v["requestIds"]), "must be an object");
  need("at", typeof v["at"] === "string", "must be an ISO string");
  return issues.length === 0;
}

export function readEnvelope(value: unknown): EnvelopeRead {
  if (!isRecord(value))
    return { ok: false, issues: [{ path: "$", message: "envelope must be an object" }] };

  const issues: Issue[] = [];
  return checkFrame(value, issues) ? { ok: true, envelope: value } : { ok: false, issues };
}
