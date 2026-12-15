"""Pure opt-in response API. No compiler, I/O, routing, lock or capability grant."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any, Literal

from .boundary import from_json, json_name, to_json
from .camps import request_id_of
from .camps.shared import TokenUsage
from .camps.validation import PROBABILITY_TOLERANCE, validate_native_questions
from .classify import classify_vendor_reply
from .decision_types import (
    AbstainedQuestion,
    AnsweredQuestion,
    BinaryAnswer,
    ChoiceAnswer,
    DecisionAcceptance,
    DecisionAttempt,
    DecisionConfidence,
    DecisionCost,
    DecisionEnvelope,
    DecisionError,
    DecisionErrorType,
    DecisionFailure,
    DecisionFallback,
    DecisionProjection,
    DecisionRequest,
    DecisionResult,
    DecisionSuccess,
    DecisionUsage,
    DecodedFailure,
    DecodedReply,
    DecodedSuccess,
    ModelIdentity,
    OrdinalAnswer,
    PortableAnswer,
    Probability,
    QuestionOutcome,
    RefusedQuestion,
    TokenCounts,
)
from .descriptors import (
    CLOUDFLARE_CLEF_FLASH_MODEL,
    GEMINI_DECISIONS_MODEL,
    MICROSOFT_DECISIONS_MODEL,
    Provider,
    descriptor_for,
    header,
)
from .envelope import EnvelopeDefinition, build_envelope
from .envelope_reader import read_decision_envelope
from .errors import Issue
from .freeze import deep_freeze
from .request_validation import decision_request_issue
from .types import ABSENT, Attempt, Cut, PriceTable, Question, Tier, WireReply
from .validation import binary_margin, is_count, is_json_value

_GEMINI_HTTP_BLOCK = frozenset({"safety", "prohibited_content", "blocklist", "image_safety", "content_blocked"})
_GEMINI_FEEDBACK_BLOCK = frozenset({"safety", "other", "blocklist", "prohibited_content", "image_safety"})


def _gemini_block_reason(status: int, body: Any) -> str | None:
    if not isinstance(body, dict):
        return None
    feedback, error = body.get("prompt_feedback"), body.get("error")
    reason = feedback.get("block_reason") if isinstance(feedback, dict) else None
    if isinstance(reason, str) and reason.strip():
        return reason if reason in _GEMINI_FEEDBACK_BLOCK else "unspecified"
    code = error.get("code") if isinstance(error, dict) else None
    return code if status == 400 and isinstance(code, str) and code in _GEMINI_HTTP_BLOCK else None


# Workers AI error codes: https://developers.cloudflare.com/workers-ai/platform/errors/
def _cloudflare_application_error(body: dict[str, Any]) -> DecisionErrorType:
    errors = body.get("errors")
    if (
        not isinstance(errors, list)
        or not errors
        or any(not isinstance(error, dict) or not is_count(error.get("code")) for error in errors)
    ):
        return "nonconformant_response"
    codes = {error["code"] for error in errors}
    if codes & {3023, 3041, 5016, 5018, 5035}:
        return "auth"
    if codes == {3040}:
        return "provider_unavailable"
    if codes == {3036}:
        return "rate_limited"
    if codes <= {3007, 3008}:
        return "timeout"
    return "invalid_request"


def _native_metadata(body: dict[str, Any], gemini: bool, microsoft: bool) -> tuple[str | None, TokenCounts] | None:
    model, usage = body.get("model"), body.get("usage")
    if gemini or microsoft:
        if (model is not None and not isinstance(model, str)) or (usage is not None and not isinstance(usage, dict)):
            return None
        input_tokens = (
            usage.get("total_input_tokens" if gemini else "input_tokens") if isinstance(usage, dict) else None
        )
        output_tokens = (
            usage.get("total_output_tokens" if gemini else "output_tokens") if isinstance(usage, dict) else None
        )
        if all(n is None or is_count(n) for n in (input_tokens, output_tokens)):
            return model, TokenCounts(input_tokens, output_tokens)
        return None
    if (
        not isinstance(model, str)
        or not isinstance(usage, dict)
        or not is_count(usage.get("input_tokens"))
        or not is_count(usage.get("output_tokens"))
    ):
        return None
    return model, TokenCounts(usage["input_tokens"], usage["output_tokens"])


def decode_decision_reply(
    request: DecisionRequest,
    tier: Tier,
    reply: WireReply,
    *,
    unavailable_sentinel: bool = False,
    policy_rejected_ids: Sequence[str] = (),
    gemini_decisions: bool = False,
    cloudflare_clef_rest: bool = False,
    microsoft_decisions: bool = False,
) -> DecodedReply:
    scoped_microsoft = microsoft_decisions is True and tier.provider == "microsoft" and tier.camp == "systemone"
    rid = header(reply.headers, "apim-request-id") if scoped_microsoft else request_id_of(tier, reply)

    def fail(
        kind: DecisionErrorType,
        message: str,
        *,
        status: int | None = None,
        retry: float | None = None,
        issues: tuple[Any, ...] | None = None,
    ) -> DecodedFailure:
        return DecodedFailure(
            False,
            None,
            DecisionError(
                kind,
                message,
                tier.id,
                ABSENT if rid is None else rid,
                ABSENT if status is None else status,
                ABSENT if retry is None else retry,
                ABSENT if issues is None else issues,
            ),
            tier.id,
            rid,
        )

    try:
        r = to_json(request)
    except (RecursionError, TypeError):
        return fail("invalid_definition", "invalid compiled request JSON")
    request_issue = decision_request_issue(r)
    if request_issue is not None:
        return fail("invalid_definition", request_issue.message, issues=(Issue("request", request_issue.message),))
    if r["family"] != tier.camp:
        return fail("invalid_definition", "request family differs from tier")
    if (
        not isinstance(policy_rejected_ids, (list, tuple))
        or any(not isinstance(id, str) or id not in [q["id"] for q in r["questions"]] for id in policy_rejected_ids)
        or len(set(policy_rejected_ids)) != len(policy_rejected_ids)
        or type(unavailable_sentinel) is not bool
    ):
        return fail("invalid_definition", "invalid policy rejection IDs or sentinel setting")
    if not is_count(reply.status) or not 100 <= reply.status <= 599:
        return fail("nonconformant_response", "invalid HTTP status")
    scoped_gemini = (
        gemini_decisions is True
        and tier.provider == "google"
        and r["family"] == "systemone"
        and r["model"] == GEMINI_DECISIONS_MODEL
    )
    scoped_clef = (
        cloudflare_clef_rest is True
        and tier.provider == "cloudflare"
        and r["family"] == "systemone"
        and r["model"] == CLOUDFLARE_CLEF_FLASH_MODEL
    )
    block = _gemini_block_reason(reply.status, reply.body) if scoped_gemini else None
    if block is not None:
        return fail("refused", f"Gemini Decisions blocked the request ({block})", status=reply.status)
    failure = classify_vendor_reply(descriptor_for(tier), reply)
    body = reply.body
    valid_body = (
        isinstance(body, dict)
        and (failure.type is None or (scoped_clef and reply.status == 429))
        and is_json_value(body)
    )
    cf_error = (
        _cloudflare_application_error(body) if scoped_clef and valid_body and body.get("success") is False else None
    )
    http_error = cf_error if reply.status == 429 and cf_error == "provider_unavailable" else failure.type
    if http_error is not None:
        return fail(
            http_error, f"HTTP {reply.status} from {tier.id}", status=reply.status, retry=failure.retry_after_ms
        )
    if not valid_body:
        return fail("nonconformant_response", "native response must contain bounded acyclic JSON")
    if cf_error is not None:
        return fail(
            cf_error, "Cloudflare Workers AI reported a REST error", status=reply.status, retry=failure.retry_after_ms
        )
    payload = body
    if scoped_clef:
        result = body.get("result")
        if body.get("success") is not True or body.get("errors") != [] or not isinstance(result, dict):
            return fail("nonconformant_response", "invalid Cloudflare Workers AI REST envelope")
        payload = result
    qs = {}
    order = {}
    for q in r["questions"]:
        kind: Literal["noul", "choice", "score"] = (
            "noul" if q["kind"] == "binary" else "score" if q["kind"] == "ordinal" else "choice"
        )
        options = (
            {"yes": (q["criteria"] or {}).get("yes", "yes"), "no": (q["criteria"] or {}).get("no", "no")}
            if q["kind"] == "binary"
            else {o["id"]: o["description"] for o in q["options" if q["kind"] == "choice" else "levels"]}
        )
        qs[q["id"]] = Question(kind, q["instructions"], options)
        order[q["id"]] = list(options)
    native, issue = validate_native_questions(
        qs,
        payload,
        r["family"],
        unavailable_sentinel=unavailable_sentinel,
        option_order=order,
        optional_score_legend=scoped_microsoft,
    )
    if native is None:
        return fail("nonconformant_response", issue or "invalid native answers")
    metadata = _native_metadata(payload, scoped_gemini, scoped_microsoft)
    if metadata is None:
        return fail("nonconformant_response", "missing or invalid native model/usage metadata")
    reported_model, token_usage = metadata
    if scoped_microsoft and reported_model is not None and reported_model.lower() != MICROSOFT_DECISIONS_MODEL:
        return fail("nonconformant_response", "Foundry returned a model other than Microsoft-Decision-1.1")
    if tier.provider == Provider.FASTINO:
        if reported_model != "glide":
            return fail("nonconformant_response", "Fastino did not report the GLiDE engine")
        for item in native.values():
            if item["type"] != "choice":
                continue
            probabilities, selected = item["probabilities"], item["choice"]
            runner_up = max(value for key, value in probabilities.items() if key != selected)
            margin = probabilities[selected] - runner_up
            if abs(margin - item["confidence"]) > PROBABILITY_TOLERANCE:
                return fail("nonconformant_response", "GLiDE confidence differs from its top-two probability margin")
    outcomes: list[QuestionOutcome] = []
    for q in r["questions"]:
        a = native[q["id"]]
        if a["type"] == "refusal":
            outcomes.append(RefusedQuestion(q["id"], "refused", None))
            continue
        answer: PortableAnswer
        if q["kind"] == "binary":
            probability = a["noul" if r["family"] == "systemone" else "probability"]
            confidence = DecisionConfidence(binary_margin(probability), "urim_derived", "binary_margin_v1", None)
            answer = BinaryAnswer("binary", probability, "yes" if probability >= 0.5 else "no", confidence, None)
        else:
            options = q["options" if q["kind"] == "choice" else "levels"]
            given = a["probabilities"]
            unavailable = unavailable_sentinel and a["confidence"] == 0 and len(given) == 0
            by_id = (
                {p["value" if q["kind"] == "choice" else "label"]: p["probability"] for p in given}
                if r["family"] == "decisions"
                else {}
            )
            distribution = (
                None
                if unavailable
                else tuple(
                    Probability(
                        o["id"],
                        given[o["id"] if q["kind"] == "choice" else str(i)]
                        if r["family"] == "systemone"
                        else by_id[o["id"]],
                    )
                    for i, o in enumerate(options)
                )
            )
            confidence = DecisionConfidence(
                None if unavailable else a["confidence"],
                None if unavailable else "native",
                None if unavailable else "provider_unspecified",
                a["confidence"],
            )
            if q["kind"] == "choice":
                answer = ChoiceAnswer("choice", a["choice"], a["choice"], confidence, distribution)
            else:
                maximum = None if distribution is None else max(p.probability for p in distribution)
                selected = (
                    None
                    if distribution is None
                    else next(p.option_id for p in distribution if p.probability == maximum)
                )
                answer = OrdinalAnswer("ordinal", a["score"], selected, confidence, distribution)
        outcomes.append(
            AbstainedQuestion(q["id"], "abstained", "quality_threshold", answer)
            if q["id"] in policy_rejected_ids
            else AnsweredQuestion(q["id"], "answered", answer)
        )
    answered = sum(o.status == "answered" for o in outcomes)
    mode = r["acceptance"]
    if answered == len(outcomes):
        acceptance = DecisionAcceptance(mode, "accepted")
    elif mode == "partial" and answered:
        acceptance = DecisionAcceptance("partial", "partial")
    else:
        acceptance = DecisionAcceptance(mode, "rejected")

    projection = DecisionProjection(
        acceptance,
        tuple(outcomes),
        ModelIdentity(r["model"], reported_model, None),
        token_usage,
    )
    raw = deep_freeze(body) if r[json_name("capture_raw")] else ABSENT
    if acceptance.status == "rejected":
        return DecodedFailure(
            False,
            projection,
            DecisionError(
                "acceptance_failed",
                "response did not meet explicit acceptance policy",
                tier.id,
                ABSENT if rid is None else rid,
            ),
            tier.id,
            rid,
            raw,
        )
    return DecodedSuccess(True, projection, None, tier.id, rid, raw)


def build_decision_result(
    *,
    decoded: DecodedReply,
    d: EnvelopeDefinition,
    contract_hash: str,
    tier: Tier,
    cuts: Mapping[str, Cut],
    attempts: Sequence[Attempt | DecisionAttempt],
    request_ids: Mapping[str, str],
    at: str,
    prices: PriceTable | None = None,
) -> DecisionResult:
    def fail(error: DecisionError) -> DecisionFailure:
        return DecisionFailure(False, None, error, tuple(from_json(DecisionAttempt, to_json(a)) for a in attempts))

    if decoded.projection is None:
        return fail(DecisionError("invalid_input", "missing decoded projection") if decoded.ok else decoded.error)
    p = decoded.projection
    if (
        decoded.tier_id != tier.id
        or (not decoded.ok and decoded.error.type != "acceptance_failed")
        or decoded.ok != (p.acceptance.status != "rejected")
    ):
        return fail(DecisionError("invalid_input", "decoded context or acceptance is inconsistent"))
    ids = dict(request_ids)
    if decoded.request_id is not None:
        ids[tier.id] = decoded.request_id
    if not any(t.id == tier.id for t in d.tiers) or (
        d.tiers[0].id != tier.id and not any(a.tier != tier.id and a.outcome != "ok" for a in attempts)
    ):
        return fail(DecisionError("invalid_input", "tier or fallback history is not established by supplied metadata"))
    base = build_envelope(
        d=d,
        contract_hash=contract_hash,
        tier=tier,
        answers={},
        cuts=cuts,
        attempts=(),
        request_ids=ids,
        at=at,
        prices=prices,
        usage=TokenUsage(p.usage.input_tokens, p.usage.output_tokens),
        raw=decoded.raw,
    )
    cost = (
        None
        if base.usage.cost is None
        else DecisionCost(base.usage.cost.amount, base.usage.cost.currency, "estimated", base.usage.cost.price_table)
    )
    ats = tuple(from_json(DecisionAttempt, to_json(a)) for a in attempts)
    prior = [a for a in ats if a.tier != tier.id]
    first = next((a for a in prior if a.tier == d.tiers[0].id), prior[0] if prior else None)
    reason = (
        "provider_unavailable"
        if first is None or first.outcome == "ok"
        else "unsupported"
        if first.outcome == "skipped_unsupported"
        else "budget"
        if first.outcome == "skipped_budget"
        else first.outcome
    )
    fallback = None if d.tiers[0].id == tier.id else DecisionFallback(d.tiers[0].id, reason, len(prior))
    envelope = DecisionEnvelope(
        "urim/2",
        base.contract,
        base.tier,
        p.acceptance,
        p.outcomes,
        p.model_identity,
        base.thresholds,
        fallback,
        ats,
        DecisionUsage(p.usage.input_tokens, p.usage.output_tokens, cost),
        base.request_ids,
        base.at,
        base.raw,
    )
    okay, issues = read_decision_envelope(to_json(envelope))
    if not okay:
        return fail(DecisionError("invalid_input", "invalid decision envelope parts", issues=tuple(issues)))
    return (
        DecisionSuccess(True, envelope, None, tuple(from_json(DecisionAttempt, to_json(a)) for a in attempts))
        if decoded.ok
        else DecisionFailure(
            False, envelope, decoded.error, tuple(from_json(DecisionAttempt, to_json(a)) for a in attempts)
        )
    )
