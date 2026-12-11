import json
from dataclasses import replace
from pathlib import Path

import pytest
from conftest import JEV, OPENAI

from urim import (
    build_result_v2,
    compile_request_v2,
    decode_reply_v2,
    define_decision_v2,
    json_schema_adapter,
    read_decision_envelope,
    tier,
)
from urim.boundary import from_json, to_json
from urim.decision_types import CapabilityProfile, CompiledRequestV2, RequestV2
from urim.errors import Issue
from urim.types import Attempt, WireReply

CASES = json.loads((Path(__file__).resolve().parents[2] / "contracts/poc-1/cases.json").read_text())["cases"]


def setup(request):
    base = JEV if request.family == "systemone" else OPENAI
    t = tier(
        provider=base.provider,
        model=request.model,
        version=base.version,
        camp=base.camp,
        question_types=base.question_types,
    )
    d = define_decision_v2(
        contract="compiled@1.0.0",
        tiers=[t],
        input=json_schema_adapter({"type": "object"}, lambda v: []),
        questions=request.questions,
    )
    p = CapabilityProfile(
        "synthetic",
        "1",
        "urim/poc-1",
        "urim/request-1",
        t.provider,
        request.family,
        request.model,
        f"https://example.invalid/v1/{request.family}",
        None,
        {},
        "supported",
        ("binary", "choice", "ordinal"),
        400,
        255,
        10,
        ("https://example.invalid/synthetic-contract",),
    )
    return t, d, p


@pytest.mark.parametrize("v", [v for v in CASES if v["expected"]["kind"] == "request"], ids=lambda v: v["id"])
def test_independent_wire(v):
    request = from_json(RequestV2, v["request"])
    t, d, p = setup(request)
    result = compile_request_v2(
        d,
        t.id,
        v["request"]["state"],
        capability=p,
        endpoint=p.endpoint,
        acceptance=request.acceptance,
        capture_raw=request.capture_raw,
    )
    assert result.ok
    wire = to_json(result.compiled.wire)
    assert to_json(result.compiled.request) == v["request"]
    assert {"path": wire["path"], "body": wire["body"]} == v["expected"]["wire"]


def test_unknown_capability():
    request = from_json(RequestV2, next(v for v in CASES if v["id"] == "decisions_binary_request")["request"])
    t, d, _ = setup(request)
    result = compile_request_v2(d, t.id, {}, capability=None)
    assert not result.ok and result.compiled is None and result.error.type == "invalid_definition"


def seed():
    return from_json(RequestV2, next(v for v in CASES if v["id"] == "decisions_binary_request")["request"])


@pytest.mark.parametrize(
    "patch",
    [
        {"support": "unknown"},
        {"support": "unsupported"},
        {"provider": "different"},
        {"family": "systemone"},
        {"model": "other-model"},
        {"endpoint": "https://other.invalid/v1/decisions"},
        {"apiVersion": "version-2"},
        {"profile": "urim/poc-99"},
        {"adapterRevision": "other"},
        {"questionKinds": ["ordinal"]},
        {"maxQuestions": None},
        {"maxQuestions": 0},
        {"maxQuestions": "400"},
        {"questionKinds": ["binary", "binary"]},
        {"endpoint": "https://secret@example.invalid/v1/decisions"},
        {"invented": True},
    ],
)
def test_capability_rejection(patch):
    request = seed()
    t, d, p = setup(request)
    # Untyped malformed config is deliberately passed at the public boundary.
    data = to_json(p)
    data.update(patch)
    bad = data if "invented" in patch else from_json(CapabilityProfile, data)
    result = compile_request_v2(d, t.id, {}, capability=bad, endpoint=p.endpoint)
    assert not result.ok and result.compiled is None and result.error.type == "invalid_definition"
    assert "flag" in result.error.issues[0].path


def test_conditional_scopes():
    t, d, p = setup(seed())
    conditional = replace(
        p,
        revision="conditional",
        api_version="test-v2",
        feature_headers={"X-Feature-Mode": "enabled"},
    )
    good = dict(
        capability=conditional,
        endpoint=p.endpoint,
        api_version="test-v2",
        feature_headers={"x-feature-mode": "enabled"},
    )
    assert compile_request_v2(d, t.id, {}, capability=p, endpoint=p.endpoint).ok
    yes = compile_request_v2(d, t.id, {}, **good)
    assert (
        yes.ok
        and dict(yes.compiled.wire.headers) == {"x-feature-mode": "enabled"}
        and yes.compiled.api_version == "test-v2"
    )
    for patch in [
        {"api_version": None},
        {"feature_headers": {}},
        {"feature_headers": {"x-feature-mode": "disabled"}},
        {"feature_headers": {"x-feature-mode": "enabled", "extra": "1"}},
        {"feature_headers": {"x-feature-mode": "enabled", "X-Feature-Mode": "enabled"}},
        {"feature_headers": {"authorization": "fake-secret"}},
    ]:
        assert not compile_request_v2(d, t.id, {}, **(good | patch)).ok
    changed = compile_request_v2(
        d, t.id, {}, **(good | {"capability": replace(conditional, sources=("https://example.invalid/review-2",))})
    )
    assert changed.ok and changed.compiled.capability.digest != yes.compiled.capability.digest
    wire = to_json(yes.compiled)
    assert to_json(from_json(CompiledRequestV2, wire)) == wire


def test_binary_criteria_rejected_without_rewrite():
    v = next(v for v in CASES if v["id"] == "systemone_custom_criteria")
    request = replace(from_json(RequestV2, v["request"]), family="decisions")
    t, d, p = setup(request)
    result = compile_request_v2(d, t.id, v["request"]["state"], capability=p, endpoint=p.endpoint)
    assert not result.ok and result.compiled is None and result.error.type == "invalid_definition"
    assert "criteria" in result.error.message


def test_numeric_order_complete_response_path():
    v = next(v for v in CASES if v["id"] == "integer_order")
    request = from_json(RequestV2, v["request"])
    t, d, p = setup(request)
    result = compile_request_v2(
        d,
        t.id,
        v["request"]["state"],
        capability=p,
        endpoint=p.endpoint,
        acceptance=request.acceptance,
        capture_raw=request.capture_raw,
    )
    assert result.ok
    assert [o.id for o in result.compiled.request.questions[0].levels] == ["10", "2", "1"]
    decoded = decode_reply_v2(result.compiled.request, t, WireReply(200, {}, v["nativeReply"]["body"], 1))
    assert to_json(decoded.projection) == v["expected"]["projection"]
    out = build_result_v2(
        d=d,
        tier=t,
        decoded=decoded,
        contract_hash="synthetic",
        cuts={},
        attempts=(Attempt(t.id, "ok", 1),),
        request_ids={},
        at="2026-11-15T00:00:00Z",
    )
    assert out.ok and read_decision_envelope(to_json(out.envelope))[0]


@pytest.mark.parametrize(
    "value", [[], None, True, 1, {"value": float("nan")}, {"value": float("inf")}, {"value": 2**53}]
)
def test_invalid_state(value):
    t, d, p = setup(seed())
    r = compile_request_v2(d, t.id, value, capability=p, endpoint=p.endpoint)
    assert not r.ok and r.error.type == "invalid_input"


def test_state_sizes():
    t, d, p = setup(seed())

    def run(state):
        return compile_request_v2(d, t.id, state, capability=p, endpoint=p.endpoint).ok

    state = {}
    for _ in range(1, 32):
        state = {"child": state}
    assert run(state) and not run({"child": state})
    assert run({str(i): 0 for i in range(4999)}) and not run({str(i): 0 for i in range(5000)})
    overhead = len(b'{"text":""}')
    assert run({"text": "x" * (262144 - overhead)}) and not run({"text": "x" * (262145 - overhead)})
    assert not run({"text": "😀" * 65534})
    cycle = {}
    cycle["self"] = cycle
    assert not run(cycle)


def test_snapshots():
    from urim import BinaryCriteria, BinaryQuestion

    request = seed()
    criteria = BinaryCriteria(yes="before", no="n")
    request = replace(
        request,
        family="systemone",
        questions=(
            BinaryQuestion(
                id="flag",
                instructions="flag",
                criteria=criteria,
            ),
        ),
    )
    t, d, p = setup(request)
    state = {"text": "before"}
    result = compile_request_v2(d, t.id, state, capability=p, endpoint=p.endpoint)
    assert result.ok
    state["text"] = "after"
    assert (
        result.compiled.request.state["text"] == "before"
        and result.compiled.request.questions[0].criteria.yes == "before"
    )


def test_schema_and_prepare_errors():
    t, d, p = setup(seed())

    def throws(v):
        raise ValueError("private sentinel")

    for changed in [
        replace(d, input=json_schema_adapter({}, throws)),
        replace(d, prepare=throws),
        replace(
            d,
            input=json_schema_adapter({}, lambda v: [Issue("private", "private sentinel")]),
        ),
    ]:
        result = compile_request_v2(changed, t.id, "private sentinel", capability=p, endpoint=p.endpoint)
        assert (
            not result.ok
            and result.error.type == "invalid_input"
            and "private sentinel" not in json.dumps(to_json(result))
        )


def test_opaque_ids_tiers_and_definitions():
    request = replace(seed(), family="systemone", questions=(replace(seed().questions[0], id="__proto__"),))
    t, d, p = setup(request)
    result = compile_request_v2(d, t.id, {}, capability=p, endpoint=p.endpoint)
    assert result.ok and "__proto__" in result.compiled.wire.body["questions"]
    assert not compile_request_v2(d, "missing", {}, capability=p, endpoint=p.endpoint).ok
    bad = replace(d, tiers=(replace(t, question_types=()),))
    assert not compile_request_v2(bad, t.id, {}, capability=p, endpoint=p.endpoint).ok
    for questions in [(request.questions[0], request.questions[0]), (replace(request.questions[0], id=False),)]:
        with pytest.raises(Exception) as error:
            define_decision_v2(
                contract=d.contract,
                tiers=d.tiers,
                input=d.input,
                questions=questions,
            )
        assert error.value.type == "invalid_definition"


def test_lower_and_common_bounds():
    from urim import ChoiceQuestion, OrdinalQuestion, QuestionOption

    request = from_json(RequestV2, next(v for v in CASES if v["id"] == "decisions_ordinal_request")["request"])
    t, d, p = setup(request)
    for bound in [None, 2]:
        assert not compile_request_v2(
            d, t.id, {}, capability=replace(p, max_ordinal_levels=bound), endpoint=p.endpoint
        ).ok
    base = seed().questions[0]
    for n, valid in [(400, True), (401, False)]:
        qs = tuple(replace(base, id=str(i)) for i in range(n))
        if valid:
            assert (
                len(
                    define_decision_v2(
                        contract=d.contract,
                        tiers=d.tiers,
                        input=d.input,
                        questions=qs,
                    ).questions
                )
                == n
            )
        else:
            with pytest.raises(Exception) as error:
                define_decision_v2(
                    contract=d.contract,
                    tiers=d.tiers,
                    input=d.input,
                    questions=qs,
                )
            assert error.value.type == "invalid_definition"
    for kind, n, valid in [
        ("choice", 255, True),
        ("choice", 256, False),
        ("ordinal", 10, True),
        ("ordinal", 11, False),
        ("ordinal", 1, False),
    ]:
        options = tuple(QuestionOption(str(i), "d") for i in range(n))
        q = (
            ChoiceQuestion(
                id="q",
                instructions="q",
                options=options,
            )
            if kind == "choice"
            else OrdinalQuestion(
                id="q",
                instructions="q",
                levels=options,
            )
        )
        if valid:
            assert define_decision_v2(
                contract=d.contract,
                tiers=d.tiers,
                input=d.input,
                questions=[q],
            ).questions
        else:
            with pytest.raises(Exception) as error:
                define_decision_v2(
                    contract=d.contract,
                    tiers=d.tiers,
                    input=d.input,
                    questions=[q],
                )
            assert error.value.type == "invalid_definition"


def test_null_selections_and_unicode_text_units():
    request = replace(seed(), questions=(replace(seed().questions[0], id="😀" * 524289),))
    t, d, p = setup(request)
    assert compile_request_v2(d, t.id, {}, capability=p, endpoint=p.endpoint).ok
    t, d, p = setup(seed())
    for kwargs in [{"acceptance": None}, {"capture_raw": None}]:
        assert not compile_request_v2(
            d,
            t.id,
            {},
            capability=p,
            endpoint=p.endpoint,
            **kwargs,
        ).ok
