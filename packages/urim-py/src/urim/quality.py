"""Named metric policy over validated outcomes. No calibration or substitution."""

from collections.abc import Sequence
from typing import Literal

from .decision_types import MetricAssessment, MetricCutoff, QuestionOutcome
from .question import Question
from .validation import is_unit_interval


def valid_quality(questions: Sequence[Question], rules: Sequence[MetricCutoff]) -> bool:
    if not isinstance(rules, (tuple, list)) or any(not isinstance(r, MetricCutoff) for r in rules):
        return False
    return len({r.question_id for r in rules}) == len(rules) and all(
        isinstance(r.question_id, str)
        and any(
            q.id == r.question_id and r.metric == ("binary_margin_v1" if q.kind == "binary" else "native_confidence")
            for q in questions
        )
        and (r.cutoff is None or is_unit_interval(r.cutoff))
        for r in rules
    )


def evaluate_quality(
    outcomes: Sequence[QuestionOutcome], rules: Sequence[MetricCutoff]
) -> tuple[tuple[str, ...], tuple[MetricAssessment, ...]]:
    assessments = []
    for r in rules:
        o = next((o for o in outcomes if o.id == r.question_id), None)
        if o is None or o.status == "refused":
            continue
        c = o.answer.confidence
        matches = (
            (c.source == "native" and c.formula == "provider_unspecified")
            if r.metric == "native_confidence"
            else (r.metric == "binary_margin_v1" and c.source == "urim_derived" and c.formula == "binary_margin_v1")
        )
        value = c.value if matches else None
        passes = r.cutoff is None or (value is not None and value >= r.cutoff)
        reason: Literal["no_cutoff", "metric_unavailable", "passed", "below_cutoff"] = (
            "no_cutoff"
            if r.cutoff is None
            else "metric_unavailable"
            if value is None
            else "passed"
            if passes
            else "below_cutoff"
        )
        assessments.append(MetricAssessment(r.question_id, r.metric, r.cutoff, value, passes, reason))
    return tuple(a.question_id for a in assessments if not a.passes), tuple(assessments)
