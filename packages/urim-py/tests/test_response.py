"""Independent accepted native/result cases through the ordered public response boundary."""

import copy
import json
from dataclasses import replace
from pathlib import Path

import pytest
from conftest import JEV, OPENAI, TRIAGE, TS

from urim import build_decision_result, decode_decision_reply, read_decision_envelope, read_envelope
from urim.boundary import from_json, to_json
from urim.decision_types import AnsweredQuestion, DecisionEnvelope, DecisionRequest
from urim.types import Attempt, WireReply

CASES = json.loads((Path(__file__).resolve().parents[2] / "contracts/poc-1/cases.json").read_text())["cases"]


def reply(body):
    return WireReply(200, {"x-request-id": "decision_request"}, body, 1)


def parts(t):
    return dict(
        d=replace(TRIAGE, tiers=(t,)),
        tier=t,
        contract_hash="sha256:" + "a" * 64,
        cuts={},
        attempts=(Attempt(t.id, "ok", 1),),
        request_ids={},
        at="2026-11-15T00:00:00.000Z",
    )


@pytest.mark.parametrize("v", [v for v in CASES if v["expected"]["kind"] != "request"], ids=lambda v: v["id"])
def test_portable_case(v):
    if "bodyText" in v.get("nativeReply", {}):
        with pytest.raises(ValueError):
            json.loads(v["nativeReply"]["bodyText"], parse_constant=lambda s: (_ for _ in ()).throw(ValueError(s)))
        return
    request = from_json(DecisionRequest, v["request"])
    tier = JEV if v["request"]["family"] == "systemone" else OPENAI
    body = v.get("nativeReply", {}).get("body", {})
    before = copy.deepcopy(body)
    decoded = decode_decision_reply(
        request,
        tier,
        reply(body),
        unavailable_sentinel=v["id"] == "conditional_unavailable",
        policy_rejected_ids=v.get("policyRejectedIds", ()),
    )
    if v["expected"]["kind"] == "error":
        assert not decoded.ok and decoded.error.type == v["expected"]["type"]
        assert build_decision_result(decoded=decoded, **parts(tier)).envelope is None
        return
    assert to_json(decoded.projection) == v["expected"]["projection"]
    assert decoded.ok == (v["expected"]["projection"]["acceptance"]["status"] != "rejected")
    if not decoded.ok:
        assert decoded.error.type == "acceptance_failed"
    result = build_decision_result(decoded=decoded, **parts(tier))
    assert result.ok == decoded.ok and result.envelope is not None
    wire = to_json(result.envelope)
    assert wire["envelope"] == "urim/2" and read_decision_envelope(wire)[0]
    assert not read_envelope(wire)[0]
    restored = from_json(DecisionEnvelope, wire)
    assert to_json(restored) == wire
    if restored.outcomes[0].status == "answered":
        assert isinstance(restored.outcomes[0], AnsweredQuestion)
        assert (
            restored.outcomes[0].answer.native_value
            == v["expected"]["projection"]["outcomes"][0]["answer"]["nativeValue"]
        )
    if v["request"]["captureRaw"]:
        assert wire["raw"] == body
    else:
        assert "raw" not in wire
    assert body == before


def seed_result(raw=False):
    v = next(v for v in CASES if v["id"] == "ordinal_expectation")
    request = replace(from_json(DecisionRequest, v["request"]), capture_raw=raw)
    decoded = decode_decision_reply(request, JEV, reply(v["nativeReply"]["body"]))
    return build_decision_result(decoded=decoded, **parts(JEV))


def test_canonical_decision_envelope_reader_and_legacy_readers_preserve_formats():
    from urim import DecisionEnvelope

    result = seed_result()
    frame = to_json(result.envelope)
    assert read_decision_envelope.__name__ == "read_decision_envelope"
    assert type(result.envelope) is DecisionEnvelope
    assert DecisionEnvelope.__name__ == "DecisionEnvelope"
    accepted, issues = read_decision_envelope(frame)
    assert accepted is True and not issues
    restored = from_json(DecisionEnvelope, frame)
    assert type(restored) is DecisionEnvelope
    assert to_json(restored) == frame
    assert not read_envelope(frame)[0]
    legacy = json.loads((TS / "test/golden/envelope.example.json").read_text())
    assert read_envelope(legacy)[0] and not read_decision_envelope(legacy)[0]
    for invalid in (
        None,
        {**frame, "envelope": "urim/3"},
        {**frame, "acceptance": {"mode": "strict", "status": "partial"}},
    ):
        rejected = read_decision_envelope(invalid)
        assert not rejected[0]


def test_reader_rejects_corrupt_fields():
    base = to_json(seed_result().envelope)
    for path, value in [
        (("envelope",), "urim/1"),
        (("outcomes", 0, "answer", "nativeValue"), 999),
        (("outcomes", 0, "answer", "selectedOptionId"), "unknown"),
        (("outcomes", 0, "answer", "confidence", "value"), 0.12),
        (("usage", "inputTokens"), True),
        (("usage", "outputTokens"), -1),
    ]:
        v = copy.deepcopy(base)
        node = v
        for k in path[:-1]:
            node = node[k]
        node[path[-1]] = value
        assert not read_decision_envelope(v)[0]
    assert read_decision_envelope({**base, "future": {"enabled": True}})[0]
    old = json.loads((TS / "test/golden/envelope.example.json").read_text())
    assert read_envelope(old)[0] and not read_decision_envelope(old)[0]


def test_raw_capture_parity_and_json_cycle():
    assert to_json(seed_result(True).envelope.outcomes) == to_json(seed_result(False).envelope.outcomes)
    v = next(v for v in CASES if v["id"] == "ordinal_expectation")
    body = copy.deepcopy(v["nativeReply"]["body"])
    body["self"] = body
    for raw in (True, False):
        request = replace(from_json(DecisionRequest, v["request"]), capture_raw=raw)
        result = decode_decision_reply(request, JEV, reply(body))
        assert not result.ok and result.error.type == "nonconformant_response"


def test_all_abstained_and_http_retry_units():
    v = next(v for v in CASES if v["id"] == "ordinal_expectation")
    for mode in ("strict", "partial"):
        request = replace(from_json(DecisionRequest, v["request"]), acceptance=mode)
        decoded = decode_decision_reply(
            request, JEV, reply(v["nativeReply"]["body"]), policy_rejected_ids=[q.id for q in request.questions]
        )
        assert not decoded.ok and decoded.projection.acceptance.status == "rejected"
        assert all(o.status == "abstained" for o in decoded.projection.outcomes)
    request = replace(from_json(DecisionRequest, v["request"]), family="decisions")
    decoded = decode_decision_reply(
        request, OPENAI, WireReply(429, {"retry-after": "2", "x-request-id": "limit_req"}, {}, 1)
    )
    assert (
        not decoded.ok
        and decoded.error.type == "rate_limited"
        and decoded.error.retry_after_ms == 2000
        and decoded.error.request_id == "limit_req"
    )


def test_metadata_policy_and_depth_failures():
    v = next(v for v in CASES if v["id"] == "ordinal_expectation")
    for raw in (False, True):
        request = replace(from_json(DecisionRequest, v["request"]), capture_raw=raw)
        for n in (-1, 1.5, True):
            body = copy.deepcopy(v["nativeReply"]["body"])
            body["usage"]["input_tokens"] = n
            d = decode_decision_reply(request, JEV, reply(body))
            assert not d.ok and d.error.type == "nonconformant_response"
        deep = {}
        for _ in range(70):
            deep = {"child": deep}
        body = copy.deepcopy(v["nativeReply"]["body"])
        body["extra"] = deep
        assert not decode_decision_reply(request, JEV, reply(body)).ok
        bad = decode_decision_reply(request, JEV, reply(v["nativeReply"]["body"]), policy_rejected_ids=["unknown"])
        assert not bad.ok and bad.error.type == "invalid_definition"


def test_nested_variants_are_typed_and_frozen():
    from dataclasses import FrozenInstanceError

    result = seed_result()
    answer = result.envelope.outcomes[0].answer
    assert not isinstance(answer, dict)
    with pytest.raises(FrozenInstanceError):
        answer.native_value = 999


def test_builder_rejects_missing_fallback_history():
    v = next(v for v in CASES if v["id"] == "ordinal_expectation")
    decoded = decode_decision_reply(from_json(DecisionRequest, v["request"]), JEV, reply(v["nativeReply"]["body"]))
    p = parts(JEV)
    p["d"] = replace(TRIAGE, tiers=(OPENAI, JEV))
    result = build_decision_result(decoded=decoded, **p)
    assert not result.ok and result.error.type == "invalid_input"


def test_timestamp_and_threshold_shapes():
    base = to_json(seed_result().envelope)
    for at in ("bad", "2026-02-30T00:00:00Z", "2026-11-15T25:00:00Z", "2026-11-15T00:00:00+24:00"):
        assert not read_decision_envelope({**base, "at": at})[0]
    assert read_decision_envelope({**base, "at": "2024-02-29T12:30:59.123456+02:00"})[0]
    assert not read_decision_envelope(
        {
            **base,
            "thresholds": {
                "broken": {
                    "value": 0.5,
                    "source": "default",
                    "passes": "yes",
                    "confidence": 0.7,
                }
            },
        }
    )[0]


def test_enums_never_coerce_arrays():
    base = to_json(seed_result().envelope)
    for path, value in [
        (("outcomes", 0, "answer", "confidence", "source"), ["native"]),
        (("outcomes", 0, "answer", "kind"), ["ordinal"]),
        (("tier", "camp"), ["systemone"]),
        (("tier", "role"), ["primary"]),
        (("attempts", 0, "outcome"), ["timeout"]),
    ]:
        v = copy.deepcopy(base)
        node = v
        for k in path[:-1]:
            node = node[k]
        node[path[-1]] = value
        assert not read_decision_envelope(v)[0]


def test_partial_acceptance_cannot_be_relabeled_as_strict():
    partial = next(v for v in CASES if v["id"] == "partial_refusal")
    request = from_json(DecisionRequest, partial["request"])
    decoded = decode_decision_reply(request, OPENAI, reply(partial["nativeReply"]["body"]))
    result = build_decision_result(decoded=decoded, **parts(OPENAI))
    assert result.ok and result.envelope.acceptance.status == "partial"

    frame = to_json(result.envelope)
    frame["acceptance"]["mode"] = "strict"
    assert not read_decision_envelope(frame)[0]
    with pytest.raises(ValueError, match="strict"):
        replace(result.envelope.acceptance, mode="strict")


def test_guardian_requires_the_requested_selector_for_all_three_question_kinds():
    for case in (c for c in CASES if c["id"] in ("binary_upper", "string_choice", "ordinal_expectation")):
        for model in (
            "guardian-1-decider",
            "guardian-decider-latest",
            "perplexity/guardian-1-decider",
            "perplexity/guardian-decider-latest",
        ):
            target = replace(JEV, provider="perplexity", model=model)
            request = from_json(DecisionRequest, {**case["request"], "model": model})
            body = case["nativeReply"]["body"]
            assert decode_decision_reply(request, target, reply({**body, "model": model})).ok
            other = "guardian-decider-latest" if model == "guardian-1-decider" else "guardian-1-decider"
            mismatch = decode_decision_reply(request, target, reply({**body, "model": other}))
            assert not mismatch.ok and mismatch.error.type == "nonconformant_response"
