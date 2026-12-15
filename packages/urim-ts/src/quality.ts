/** Named metric policy over already validated native outcomes. No calibration or score substitution. */
import type { Question } from "./question.ts";
import type { MetricCutoff, MetricAssessment, QuestionOutcome } from "./decision-types.ts";
import { isUnitInterval } from "./validation.ts";
export function validQuality(questions: readonly Question[], rules: readonly MetricCutoff[]): boolean {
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
        (r.cutoff === null || isUnitInterval(r.cutoff))
      );
    })
  );
}
export function evaluateQuality(
  outcomes: readonly QuestionOutcome[],
  rules: readonly MetricCutoff[],
): {
  readonly rejectedIds: readonly string[];
  readonly assessments: readonly MetricAssessment[];
} {
  const assessments: MetricAssessment[] = [];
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
