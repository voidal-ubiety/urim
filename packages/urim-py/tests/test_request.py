import json
from dataclasses import replace
from pathlib import Path

import pytest
from conftest import JEV, OPENAI

from urim import (
    Choice,
    Noul,
    QuestionOption,
    Score,
    build_decision_result,
    compile_request,
    decode_decision_reply,
    define_resolved_decision,
    json_schema_adapter,
    read_decision_envelope,
    tier,
)
from urim.boundary import from_json, to_json
from urim.decision_types import CapabilityProfile, CompiledRequest, DecisionRequest
from urim.descriptors import native_image_binding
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
    d = define_resolved_decision(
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
    request = from_json(DecisionRequest, v["request"])
    t, d, p = setup(request)
    result = compile_request(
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


@pytest.mark.parametrize("family", ["systemone", "decisions"])
def test_same_choice_noul_and_score_compile_for_both_families(family):
    options = (QuestionOption("low", "Can wait"), QuestionOption("high", "Urgent"))
    questions = (
        Choice(
            id="priority",
            instructions="Which queue?",
            options=options,
        ),
        Noul(id="refund", instructions="Requesting a refund?"),
        Score(
            id="impact",
            instructions="Rate impact.",
            levels=options,
        ),
    )
    request = next(v["request"] for v in CASES if v["id"] == family + "_binary_request")
    t, d, p = setup(replace(from_json(DecisionRequest, request), questions=questions))
    result = compile_request(d, t.id, {}, capability=p, endpoint=p.endpoint)
    assert result.ok
    wire = result.compiled.wire.body["questions"]
    native = wire.values() if family == "systemone" else wire
    assert [q["type"] for q in native] == ["choice", "noul" if family == "systemone" else "predicate", "score"]
    assert [q.kind for q in result.compiled.request.questions] == ["choice", "binary", "ordinal"]


def test_unknown_capability():
    request = from_json(DecisionRequest, next(v for v in CASES if v["id"] == "decisions_binary_request")["request"])
    t, d, _ = setup(request)
    result = compile_request(d, t.id, {}, capability=None)
    assert not result.ok and result.compiled is None and result.error.type == "invalid_definition"


def seed():
    return from_json(DecisionRequest, next(v for v in CASES if v["id"] == "decisions_binary_request")["request"])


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
    result = compile_request(d, t.id, {}, capability=bad, endpoint=p.endpoint)
    assert not result.ok and result.compiled is None and result.error.type == "invalid_definition"
    assert "flag" in result.error.issues[0].path


def test_conditional_scopes():
    t, d, p = setup(seed())
    conditional = replace(
        p,
        revision="conditional",
        api_version="test-preview",
        feature_headers={"X-Feature-Mode": "enabled"},
    )
    good = dict(
        capability=conditional,
        endpoint=p.endpoint,
        api_version="test-preview",
        feature_headers={"x-feature-mode": "enabled"},
    )
    assert compile_request(d, t.id, {}, capability=p, endpoint=p.endpoint).ok
    yes = compile_request(d, t.id, {}, **good)
    assert (
        yes.ok
        and dict(yes.compiled.wire.headers) == {"x-feature-mode": "enabled"}
        and yes.compiled.api_version == "test-preview"
    )
    for patch in [
        {"api_version": None},
        {"feature_headers": {}},
        {"feature_headers": {"x-feature-mode": "disabled"}},
        {"feature_headers": {"x-feature-mode": "enabled", "extra": "1"}},
        {"feature_headers": {"x-feature-mode": "enabled", "X-Feature-Mode": "enabled"}},
        {"feature_headers": {"authorization": "fake-secret"}},
    ]:
        assert not compile_request(d, t.id, {}, **(good | patch)).ok
    changed = compile_request(
        d, t.id, {}, **(good | {"capability": replace(conditional, sources=("https://example.invalid/review-2",))})
    )
    assert changed.ok and changed.compiled.capability.digest != yes.compiled.capability.digest
    wire = to_json(yes.compiled)
    assert to_json(from_json(CompiledRequest, wire)) == wire


def test_binary_criteria_rejected_without_rewrite():
    v = next(v for v in CASES if v["id"] == "systemone_custom_criteria")
    request = replace(from_json(DecisionRequest, v["request"]), family="decisions")
    t, d, p = setup(request)
    result = compile_request(d, t.id, v["request"]["state"], capability=p, endpoint=p.endpoint)
    assert not result.ok and result.compiled is None and result.error.type == "invalid_definition"
    assert "criteria" in result.error.message


def test_numeric_order_complete_response_path():
    v = next(v for v in CASES if v["id"] == "integer_order")
    request = from_json(DecisionRequest, v["request"])
    t, d, p = setup(request)
    result = compile_request(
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
    decoded = decode_decision_reply(result.compiled.request, t, WireReply(200, {}, v["nativeReply"]["body"], 1))
    assert to_json(decoded.projection) == v["expected"]["projection"]
    out = build_decision_result(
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
    r = compile_request(d, t.id, value, capability=p, endpoint=p.endpoint)
    assert not r.ok and r.error.type == "invalid_input"


def test_state_sizes():
    t, d, p = setup(seed())

    def run(state):
        return compile_request(d, t.id, state, capability=p, endpoint=p.endpoint).ok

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
    result = compile_request(d, t.id, state, capability=p, endpoint=p.endpoint)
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
        result = compile_request(changed, t.id, "private sentinel", capability=p, endpoint=p.endpoint)
        assert (
            not result.ok
            and result.error.type == "invalid_input"
            and "private sentinel" not in json.dumps(to_json(result))
        )


def test_opaque_ids_tiers_and_definitions():
    request = replace(seed(), family="systemone", questions=(replace(seed().questions[0], id="__proto__"),))
    t, d, p = setup(request)
    result = compile_request(d, t.id, {}, capability=p, endpoint=p.endpoint)
    assert result.ok and "__proto__" in result.compiled.wire.body["questions"]
    assert not compile_request(d, "missing", {}, capability=p, endpoint=p.endpoint).ok
    bad = replace(d, tiers=(replace(t, question_types=()),))
    assert not compile_request(bad, t.id, {}, capability=p, endpoint=p.endpoint).ok
    for questions in [(request.questions[0], request.questions[0]), (replace(request.questions[0], id=False),)]:
        with pytest.raises(Exception) as error:
            define_resolved_decision(
                contract=d.contract,
                tiers=d.tiers,
                input=d.input,
                questions=questions,
            )
        assert error.value.type == "invalid_definition"


def test_lower_and_common_bounds():
    from urim import ChoiceQuestion, OrdinalQuestion, QuestionOption

    request = from_json(DecisionRequest, next(v for v in CASES if v["id"] == "decisions_ordinal_request")["request"])
    t, d, p = setup(request)
    for bound in [None, 2]:
        assert not compile_request(d, t.id, {}, capability=replace(p, max_ordinal_levels=bound), endpoint=p.endpoint).ok
    base = seed().questions[0]
    for n, valid in [(400, True), (401, False)]:
        qs = tuple(replace(base, id=str(i)) for i in range(n))
        if valid:
            assert (
                len(
                    define_resolved_decision(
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
                define_resolved_decision(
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
            assert define_resolved_decision(
                contract=d.contract,
                tiers=d.tiers,
                input=d.input,
                questions=[q],
            ).questions
        else:
            with pytest.raises(Exception) as error:
                define_resolved_decision(
                    contract=d.contract,
                    tiers=d.tiers,
                    input=d.input,
                    questions=[q],
                )
            assert error.value.type == "invalid_definition"


def test_null_selections_and_unicode_text_units():
    request = replace(seed(), questions=(replace(seed().questions[0], id="😀" * 524289),))
    t, d, p = setup(request)
    assert compile_request(d, t.id, {}, capability=p, endpoint=p.endpoint).ok
    t, d, p = setup(seed())
    for kwargs in [{"acceptance": None}, {"capture_raw": None}]:
        assert not compile_request(d, t.id, {}, capability=p, endpoint=p.endpoint, **kwargs).ok


def test_explicit_png_is_native_content():
    request = from_json(DecisionRequest, next(v for v in CASES if v["id"] == "decisions_binary_request")["request"])
    t, d, p = setup(replace(request, model=OPENAI.model))
    visual = replace(d, image_field="photo")
    photo = "data:image/png;base64,iVBORw0KGgo="
    state = {
        "text": "Inspect",
        "count": 3,
        "photo": photo,
    }
    result = compile_request(visual, t.id, state, capability=p, endpoint=p.endpoint)
    assert result.ok
    assert to_json(result.compiled.wire)["body"]["input"][0]["content"] == [
        {"type": "input_text", "text": '{"count":3,"text":"Inspect"}'},
        {"type": "input_image", "image_url": photo},
    ]
    for bad in (None, "", "https://example.invalid/image", "data:image/png;base64,!"):
        rejected = compile_request(visual, t.id, {"photo": bad}, capability=p, endpoint=p.endpoint)
        assert rejected.error.type == "invalid_input"


@pytest.mark.parametrize("photo", ["data:image/png;base64,iVBORw0KGgo=", "data:image/jpeg;base64,/9j/4AD/2Q=="])
def test_stock_client_sends_native_image_for_decision_and_flow(photo):
    import asyncio

    import httpx

    from urim import (
        ChoiceQuestion,
        FlowBranch,
        QuestionOption,
        RoutingPolicy,
        RoutingTarget,
        UrimClient,
        define_decision,
        define_decision_flow,
    )

    request = from_json(DecisionRequest, next(v for v in CASES if v["id"] == "decisions_binary_request")["request"])
    t, d, profile = setup(replace(request, model=OPENAI.model))
    routing = RoutingPolicy(targets=(RoutingTarget(t.id, profile, endpoint=profile.endpoint),))
    question = ChoiceQuestion(
        id="color",
        instructions="Which color?",
        options=(QuestionOption("red", "Red"), QuestionOption("blue", "Blue")),
    )
    spec = dict(contract="demo.color", tiers=[t], input=d.input, image_field="photo")
    ordinary = define_decision(**spec, questions=[question])
    flow = define_decision_flow(**spec, start=FlowBranch(question=question, cases={"red": "hold", "blue": "pass"}))
    bodies = []

    def respond(req):
        bodies.append(json.loads(req.content))
        answer = {
            "name": "color",
            "type": "choice",
            "choice": "red",
            "confidence": 1,
            "probabilities": [{"value": "red", "probability": 1}, {"value": "blue", "probability": 0}],
        }
        return httpx.Response(
            200,
            json={
                "model": t.model,
                "usage": {"input_tokens": 3, "output_tokens": 1},
                "answers": [answer],
            },
        )

    async def exercise():
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as http:
            client = UrimClient(
                routing=routing,
                credentials={"openai": "fixture"},
                http=http,
            )
            assert (await client.decide(ordinary, {"photo": photo})).ok
            assert (await client.decide(flow, {"photo": photo})).disposition == "hold"
            assert (await client.decide(ordinary, {})).error.type == "invalid_input"
            for invalid in (
                "data:image/png;base64,/9j/4AD/2Q==",
                "data:image/jpeg;base64,iVBORw0KGgo=",
                "data:image/jpeg;base64,!",
            ):
                assert (await client.decide(flow, {"photo": invalid})).error.type == "invalid_input"

    asyncio.run(exercise())
    assert len(bodies) == 2
    assert all(b["input"][0]["content"][1] == {"type": "input_image", "image_url": photo} for b in bodies)


def test_liquid_images_require_an_exact_provider_and_model_pair():
    fixture = json.loads((Path(__file__).resolve().parents[2] / "conformance/model-lifecycle.json").read_text())
    for model in fixture["catalog"]["liquid"]:
        assert native_image_binding("liquid", model) == "images", model
        assert native_image_binding("other", model) is None, model
    for model in fixture["unsupportedImages"]:
        assert native_image_binding("liquid", model) is None, model


@pytest.mark.parametrize(
    "model,version,wire",
    [
        ("jev-preview", "1", "jev-preview"),
        ("jev-1.14.0", "1", "jev-1.14.0"),
        ("jev-1.16.0", "1", "jev-1.16.0"),
        ("jev", "1.16.0", "jev-1.16.0"),
    ],
)
def test_jev_images_require_the_reviewed_feature_header_on_both_scopes(model, version, wire):
    registry = Path(__file__).resolve().parents[2] / "conformance/built-in-providers.json"
    provider = json.loads(registry.read_text())["systemone"]["provider"]
    request = from_json(DecisionRequest, next(v for v in CASES if v["id"] == "decisions_binary_request")["request"])
    base, d, p = setup(replace(request, model=wire, family="systemone"))
    t = tier(
        provider=provider,
        model=model,
        version=version,
        camp=base.camp,
        question_types=base.question_types,
    )
    visual = replace(d, tiers=(t,), image_field="photo")
    enabled = {provider + "-danger-zone-images": "true"}
    disabled = {provider + "-danger-zone-images": "false"}

    def compile(headers, reviewed):
        return compile_request(
            visual,
            t.id,
            {"photo": "data:image/png;base64,iVBORw0KGgo="},
            endpoint=p.endpoint,
            feature_headers=headers,
            capability=replace(p, provider=provider, feature_headers=reviewed),
        )

    for headers, reviewed in (({}, {}), (enabled, {}), ({}, enabled), (disabled, disabled)):
        assert compile(headers, reviewed).error.type == "invalid_definition"
    result = compile(enabled, enabled)
    assert result.ok and result.compiled.request.model == wire
    assert dict(result.compiled.wire.headers) == enabled


def test_public_compilation_revalidates_changed_definition_before_parsing():
    case = next(c for c in CASES if c["expected"]["kind"] == "request")
    tier, definition, profile = setup(from_json(DecisionRequest, case["request"]))
    parsed = []
    changed = replace(
        definition,
        input=json_schema_adapter({}, lambda value: parsed.append(value) or []),
        questions=(definition.questions[0],) * 2,
    )

    result = compile_request(changed, tier.id, {}, capability=profile, endpoint=profile.endpoint)
    assert not result.ok and result.error.type == "invalid_definition"
    assert not parsed


def test_fastino_hosted_glide_checks_the_actual_route_and_question_before_dispatch():
    provider = "fastino"
    model = "fastino/GLiDE"
    endpoint = "https://api.fastino.ai/v1/systemone"

    def compile_for(url, selector=model, kind="choice", headers=None):
        case = next(v for v in CASES if v["id"] == f"systemone_{kind}_request")
        _, definition, profile = setup(from_json(DecisionRequest, case["request"]))
        target = tier(
            provider=provider,
            model=selector,
            version="fixture",
            camp="systemone",
            question_types=("choice", "noul", "score"),
        )
        scope = replace(profile, provider=provider, model=selector, endpoint=url, feature_headers=headers or {})
        return compile_request(
            replace(definition, tiers=(target,)),
            target.id,
            {"text": "A ticket"},
            endpoint=url,
            capability=scope,
            feature_headers=headers,
        )

    assert compile_for(endpoint).ok
    for result in (
        compile_for("https://example.invalid/v1/systemone"),
        compile_for("http://api.fastino.ai/v1/systemone"),
        compile_for(endpoint + "/other"),
        compile_for(endpoint, "fastino/custom"),
        compile_for(endpoint, kind="binary"),
        compile_for(endpoint, kind="ordinal"),
        compile_for(endpoint, headers={"x-feature": "unreviewed"}),
    ):
        assert not result.ok and result.error.type == "invalid_definition"


def test_guardian_images_are_inline_data_urls_at_the_direct_endpoint_only():
    fixture = json.loads((Path(__file__).resolve().parents[2] / "conformance/model-lifecycle.json").read_text())
    photos = fixture["photos"]
    provider = "perplexity"
    endpoint = "https://api.perplexity.ai/v1/decisions"
    case = next(v for v in CASES if v["id"] == "systemone_choice_request")
    _, definition, profile = setup(from_json(DecisionRequest, case["request"]))

    def compile_for(model, photo, url=endpoint):
        target = tier(provider=provider, model=model, version="1", camp="systemone", question_types=("choice",))
        return compile_request(
            replace(definition, tiers=(target,), image_field="photo"),
            target.id,
            {"text": "Review", "photo": photo},
            endpoint=url,
            capability=replace(profile, provider=provider, model=model, endpoint=url),
        )

    for model in (name for name in fixture["catalog"][provider] if "guardian" in name):
        for photo in photos.values():
            result = compile_for(model, photo)
            assert result.ok
            body = result.compiled.wire.body
            assert body["model"] == model
            assert body["state"] == {"text": "Review", "photo": {"type": "image_url", "image_url": {"url": photo}}}
        assert compile_for(model, photos["png"].replace("png", "jpeg")).error.type == "invalid_input"
        assert compile_for(model, photos["png"], "https://example.invalid").error.type == "invalid_definition"
        assert native_image_binding("other", model) is None
    assert compile_for("guardian-unreviewed", photos["png"]).error.type == "invalid_definition"
