/** Named metric policy over already validated native outcomes. No calibration or score substitution. */
import type { Question } from "./question.ts";
import type { MetricCutoffV2, MetricAssessmentV2, QuestionOutcome } from "./decision-types.ts";
import { unitV2 } from "./envelope-reader.ts";
export function validQualityV2(questions: readonly Question[], rules: readonly MetricCutoffV2[]): boolean {
  return (
    Array.isArray(rules) &&
    new Set(rules.map((r) => r?.questionId)).size === rules.length &&
    rules.every((r) => {
      const q = questions.find((q) => q.id === r?.questionId);
      return (
        r !== null &&
        typeof r === "object" &&
        Object.keys(r).every((k) => ["questionId", "metric", "cutoff"].includes(k)) &&
        q !== undefined &&
        r.metric === (q.kind === "binary" ? "binary_margin_v1" : "native_confidence") &&
        (r.cutoff === null || unitV2(r.cutoff))
      );
    })
  );
}
export function evaluateQualityV2(
  outcomes: readonly QuestionOutcome[],
  rules: readonly MetricCutoffV2[],
): {
  readonly rejectedIds: readonly string[];
  readonly assessments: readonly MetricAssessmentV2[];
} {
  const assessments: MetricAssessmentV2[] = [];
  for (const r of rules) {
    const o = outcomes.find((o) => o.id === r.questionId);
    if (o === undefined || o.status === "refused") continue;
    const c = o.answer.confidence;
    const matches =
      r.metric === "native_confidence"
        ? c.source === "native" && c.formula === "provider_unspecified"
        : r.metric === "binary_margin_v1" && c.source === "urim_derived" && c.formula === "binary_margin_v1";
    const value = matches ? c.value : null;
    const passes = r.cutoff === null || (value !== null && value >= r.cutoff);
    assessments.push(
      Object.freeze({
        ...r,
        value,
        passes,
        reason:
          r.cutoff === null
            ? "no_cutoff"
            : value === null
              ? "metric_unavailable"
              : passes
                ? "passed"
                : "below_cutoff",
      }),
    );
  }
  return Object.freeze({
    assessments: Object.freeze(assessments),
    rejectedIds: Object.freeze(assessments.filter((a) => !a.passes).map((a) => a.questionId)),
  });
}
