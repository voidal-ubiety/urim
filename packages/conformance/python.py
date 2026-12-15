"""Independent assertions run in a fresh process against source or the installed wheel."""

import asyncio
import json
import os
import sys
from copy import deepcopy
from dataclasses import replace
from hashlib import sha256
from io import BytesIO
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[1]
ENTRY = Path(os.environ.get("URIM_CONFORMANCE_PYTHON_PATH", ROOT / "urim-py/src")).resolve()
sys.path.insert(0, str(ENTRY))
import httpx  # noqa: E402
import urim as u  # noqa: E402
from urim import adapters  # noqa: E402
from urim.adapters import http_adapter, openai_decisions  # noqa: E402
from urim.boundary import from_json, parse_price_table, to_json  # noqa: E402
from urim.descriptors import DESCRIPTORS, GENERIC_ERRORS, AuthSpec, Descriptor  # noqa: E402
from urim.question import question_from_json  # noqa: E402
from urim.testing import SendIO  # noqa: E402
from urim.types import WireRequest  # noqa: E402
from urim.decision_types import AnsweredQuestion, ChoiceAnswer, DecisionRequest  # noqa: E402

assert Path(u.__file__).resolve().is_relative_to(ENTRY), "Conformance imported an unexpected package"
CASES = json.loads((ROOT / "contracts/poc-1/cases.json").read_text())["cases"]
WIRE = json.loads((ROOT / "conformance/wire-cases.json").read_text())
PROVIDER_CONTROLS = json.loads((ROOT / "conformance/built-in-providers.json").read_text())
LIQUID = json.loads((ROOT / "conformance/liquid-d12.json").read_text())
PERPLEXITY = json.loads((ROOT / "conformance/perplexity-decider.json").read_text())
SAGEMAKER = json.loads((ROOT / "conformance/sagemaker-decider.json").read_text())
GEMINI = json.loads((ROOT / "conformance/gemini-decisions.json").read_text())
CLEF = json.loads((ROOT / "conformance/cloudflare-clef.json").read_text())
FOUNDRY = json.loads((ROOT / "conformance/microsoft-foundry.json").read_text())
CLIENT_ERRORS = json.loads((ROOT / "conformance/client-errors.json").read_text())["cases"]
observations = []
sdk_identities = []


def setup(request, sentinel=False):
    d = Descriptor(
        "fake-systemone",
        "systemone",
        "https://example.invalid/v1/systemone",
        (AuthSpec("authorization", "Bearer", "FAKE_SYSTEMONE_API_KEY"),),
        GENERIC_ERRORS,
        request_id_header="x-request-id",
        confidence_unavailable_sentinel=sentinel,
    )
    DESCRIPTORS[d.provider] = d
    t = u.tier(
        provider=d.provider if request.family == "systemone" else "openai",
        model=request.model,
        version="1.0.0",
        camp=request.family,
        question_types=["noul", "choice", "score"],
    )
    definition = u.define_resolved_decision(
        contract="conformance@1.0.0",
        tiers=[t],
        input=u.json_schema_adapter({"type": "object"}, lambda v: []),
        questions=request.questions,
    )
    endpoint = f"https://example.invalid/v1/{request.family}"
    capability = u.CapabilityProfile(
        "synthetic",
        "1",
        "urim/poc-1",
        "urim/request-1",
        t.provider,
        request.family,
        request.model,
        endpoint,
        "synthetic-v1",
        {"x-synthetic-feature": "enabled"},
        "supported",
        ("binary", "choice", "ordinal"),
        400,
        255,
        10,
        ("https://example.invalid/synthetic-contract",),
    )
    target = u.RoutingTarget(
        t.id,
        capability,
        endpoint=endpoint,
        api_version=capability.api_version,
        feature_headers=capability.feature_headers,
    )
    policy = u.RoutingPolicy(
        (target,),
        on=(),
        acceptance=request.acceptance,
        capture_raw=request.capture_raw,
    )
    return (
        definition,
        policy,
        http_adapter(d) if request.family == "systemone" else openai_decisions(),
    )


def projected(result):
    if result.envelope is None:
        return None
    e = to_json(result.envelope)
    return {k: e[k] for k in ("acceptance", "outcomes", "modelIdentity")} | {
        "usage": {k: e["usage"][k] for k in ("inputTokens", "outputTokens")}
    }


async def execute(request, handler, sentinel=False, rejected=(), cancel=None, cutoff=1):
    definition, policy, adapter = setup(request, sentinel)
    if rejected:
        from dataclasses import replace

        target = policy.targets[0]
        quality = tuple(
            u.MetricCutoff(
                id,
                "binary_margin_v1"
                if next(q.kind for q in request.questions if q.id == id) == "binary"
                else "native_confidence",
                cutoff,
            )
            for id in rejected
        )
        policy = replace(policy, targets=(replace(target, quality=quality),))
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
        deps = dict(
            adapters=[adapter],
            http=http,
            env={"FAKE_SYSTEMONE_API_KEY": "synthetic", "OPENAI_API_KEY": "synthetic"},
            now=lambda: 0,
            hook_ids=u.HookIds(
                input="conformance/input-1",
                clock="conformance/clock-1",
                transport="conformance/transport-1",
            ),
        )
        emitted = u.create_policy_client(**deps).emit(definition, policy)
        lock = u.create_execution_lock(emitted)
        sdk_identities.append(
            {
                "hash": emitted.hash,
                "behaviors": to_json(emitted.document)["behaviors"],
                "pins": to_json(emitted.document)["pins"],
            }
        )
        client = u.create_policy_client(
            **deps,
            mode="prod",
            registrations=[u.PolicyBoundRegistration(definition, policy, lock)],
        )
        result = await client.decide(definition, request.state, policy, cancel=cancel)
        assert not http.is_closed, "SDK closed caller-owned HTTP client"
        return result


async def corpus_case(v):
    calls = []

    def handler(req):
        calls.append(req)
        assert req.headers["x-synthetic-feature"] == "enabled"
        native = v.get("nativeReply", {})
        text = native.get("bodyText", json.dumps(native.get("body", {})))
        return httpx.Response(
            native.get("status", 200),
            content=text.encode(),
            headers={
                "content-type": "application/json",
                "x-request-id": "synthetic-rid",
            },
        )

    try:
        request = from_json(DecisionRequest, v["request"])
        r = await execute(
            request,
            handler,
            v["id"] == "conditional_unavailable",
            v.get("policyRejectedIds", ()),
        )
        expected = v["expected"]
        if expected["kind"] == "request":
            assert len(calls) == 1, v["id"]
            assert {
                "path": calls[0].url.path,
                "body": json.loads(calls[0].content),
            } == expected["wire"], v["id"]
        elif expected["kind"] == "error":
            assert not r.ok and r.error.type == CLIENT_ERRORS.get(v["id"], {}).get("type", expected["type"]), (
                v["id"],
                r,
            )
            if r.error.type in ("invalid_definition", "invalid_input"):
                assert not calls
        else:
            assert projected(r) == expected["projection"], (v["id"], projected(r))
            assert r.ok == (expected["projection"]["acceptance"]["status"] != "rejected")
            assert u.read_decision_envelope(to_json(r.envelope))[0]
            assert ("raw" in to_json(r.envelope)) == request.capture_raw
            if request.capture_raw:
                assert to_json(r.envelope)["raw"] == v["nativeReply"]["body"]
        observations.append(
            {
                "id": v["id"],
                "calls": len(calls),
                "projection": projected(r),
                "error": None if r.error is None else r.error.type,
            }
        )
    except u.UrimError as error:
        assert v["expected"]["kind"] == "error" and v["expected"]["type"] == error.type == "invalid_definition", (
            v["id"],
            error,
        )
        assert not calls
        observations.append(
            {
                "id": v["id"],
                "calls": 0,
                "projection": None,
                "error": error.type,
            }
        )


async def corpus():
    for v in CASES:
        await corpus_case(v)


def wire_body(id, family):
    answer = (
        {"flag": {"type": "noul", "noul": 0.9}}
        if family == "systemone"
        else [
            {
                "name": "flag",
                "type": "predicate",
                "probability": 0.9,
            }
        ]
    )
    value = {
        "model": "fixture-model",
        "usage": {"input_tokens": 1, "output_tokens": 0},
        "answers": answer,
    }
    media, headers = "application/json", {}
    if id == "string_syntax":
        value["extra"] = 'quoted " { } , : \\ still a string'
    if id == "sibling_names":
        value["extra"] = [{"flag": 1}, {"flag": 2}]
    if id in ("depth_limit", "too_deep"):
        v = 0
        for _ in range(63 if id == "depth_limit" else 64):
            v = [v]
        value["extra"] = v
    if id == "utf8_split":
        value["extra"] = "é" * 32769
    if id == "utf8_over_limit":
        value["extra"] = "é" * (WIRE["maxBytes"] // 2)
    text = json.dumps(value, separators=(",", ":"), ensure_ascii=False)
    if id == "suffix":
        media = "application/problem+json"
    if id == "charset":
        media = "Application/JSON; charset=utf-8"
    if id == "missing_media":
        media = None
    if id in ("wrong_media", "error_html"):
        media = "text/html"
    if id == "malformed":
        text = "{"
    if id == "duplicate_root":
        text = '{"model":"ignored",' + text[1:]
    if id == "duplicate_escaped":
        text = text[:-1] + ',"extra":{"flag":1,"fl\\u0061g":2}}'
    if id == "invalid_utf8":
        text = text[:-1] + ',"extra":"X"}'
    data = bytearray(text.encode())
    if id == "invalid_utf8":
        data[-3] = 255
    if id in ("exact_limit", "over_limit", "small_length_large_body", "error_large"):
        data.extend(b" " * (WIRE["maxBytes"] + (id != "exact_limit") - len(data)))
    if id == "small_length_large_body":
        headers["content-length"] = "1"
    if id == "large_length_small_body":
        headers["content-length"] = "999999999"
    if media is not None:
        headers["content-type"] = media
    headers.update({"x-request-id": "wire-rid", "retry-after": "2"})
    return bytes(data), headers


async def wire_case(family, v):
    if os.environ.get("URIM_CONFORMANCE_WIRE_FILTER") and v["id"] != os.environ["URIM_CONFORMANCE_WIRE_FILTER"]:
        return
    request = from_json(
        DecisionRequest,
        next(c for c in CASES if c["id"] == family + "_binary_request")["request"],
    )
    data, headers = wire_body(v["id"], family)
    cancel = asyncio.Event()
    state = {
        "closed": False,
        "pulls": 0,
        "calls": 0,
    }

    class Stream(httpx.AsyncByteStream):
        async def __aiter__(self):
            n = 1 if v["id"] in ("transfer_failure", "cancel_transfer", "tiny_chunks") else 65536
            if v["id"] == "empty_chunks":
                state["pulls"] += 1
                yield b""
            for offset in range(0, len(data), n):
                state["pulls"] += 1
                if state["pulls"] == 2 and v["id"] in (
                    "transfer_failure",
                    "cancel_transfer",
                ):
                    if v["id"] == "cancel_transfer":
                        cancel.set()
                    raise httpx.ReadError("synthetic transfer")
                yield data[offset : offset + n]

        async def aclose(self):
            state["closed"] = True

    def handler(req):
        state["calls"] += 1
        return httpx.Response(v.get("status", 200), headers=headers, stream=Stream())

    r = await execute(request, handler, cancel=cancel)
    if v["accepted"]:
        assert r.ok, (v["id"], family, r)
    else:
        assert not r.ok and r.error.type == v.get("error", "nonconformant_response"), (v["id"], family, r)
    assert state["calls"] == 1 and state["closed"], (v["id"], state)
    if "limit" in v["id"] or v["id"] == "error_large":
        assert state["pulls"] <= 66, (v["id"], state)
    if v.get("status"):
        assert r.error.request_id == "wire-rid", (v["id"], r.error)
    observations.append(
        {
            "id": "wire/" + family + "/" + v["id"],
            "ok": r.ok,
            "error": None if r.error is None else r.error.type,
            "calls": state["calls"],
        }
    )


async def wire_cases():
    for family in ("systemone", "decisions"):
        for v in WIRE["cases"]:
            await wire_case(family, v)


async def chain_case(v):
    first = from_json(
        DecisionRequest,
        next(c for c in CASES if c["id"] == "decisions_binary_request")["request"],
    )
    second = from_json(
        DecisionRequest,
        next(c for c in CASES if c["id"] == "systemone_binary_request")["request"],
    )
    d1, p1, a1 = setup(first)
    d2, p2, a2 = setup(second)
    clock, calls = 0, 0

    def prepare(value):
        nonlocal clock
        clock = v["prepareClock"]
        return value

    d = replace(
        d1,
        tiers=(*d1.tiers, *d2.tiers),
        prepare=prepare if "prepareClock" in v else None,
    )
    targets = tuple(
        replace(t, quality=(u.MetricCutoff("flag", "binary_margin_v1", 0.7),)) for t in (*p1.targets, *p2.targets)
    )
    if v.get("attemptDeadline"):
        targets = (replace(targets[0], timeout_ms=v["attemptDeadline"]), targets[1])
    if v.get("skipUnsupported"):
        targets = (
            replace(
                targets[0],
                capability=replace(targets[0].capability, support="unsupported"),
            ),
            targets[1],
        )
    policy = u.RoutingPolicy(targets, on=tuple(v["on"]), skip_unsupported=v.get("skipUnsupported", False))
    if v.get("cost"):
        c = v["cost"]
        prices = parse_price_table(
            {
                "id": "synthetic",
                "asOf": "2026-11-16",
                "url": "https://example.invalid/prices",
                "entries": {
                    t.id: {"perCall": c["rows"][i], "currency": "USD"}
                    for i, t in enumerate(d.tiers)
                    if c["rows"][i] is not None
                },
            }
        )
        policy = replace(policy, cost=u.CostPolicy(c["mode"], c["limit"], "USD", prices))

    async def handler(req):
        nonlocal calls
        request = json.loads(req.content)
        kind = ("high" if v.get("skipUnsupported") else v["primary"]) if calls == 0 else v.get("secondary", "high")
        calls += 1
        if kind == "network":
            raise httpx.ConnectError("synthetic")
        if kind == "internal":
            raise RuntimeError("synthetic programming failure")
        if kind == "hang":
            await asyncio.Event().wait()
        status = {
            "rate": 429,
            "quota": 429,
            "timeout": 408,
            "auth": 401,
            "request": 400,
        }.get(kind, 200)
        p = 0.6 if kind == "low" else 0.9
        body = (
            {"error": {"code": "organization_spend_limit_exceeded" if kind == "quota" else "synthetic"}}
            if status != 200
            else {
                "model": request["model"],
                "usage": {"input_tokens": 1, "output_tokens": 0},
                "answers": [
                    {
                        "name": "flag",
                        "type": "predicate",
                        "probability": p,
                    }
                ]
                if isinstance(request["questions"], list)
                else {"flag": {"type": "noul", "noul": p}},
            }
        )
        return httpx.Response(
            status,
            content=("{" if kind == "malformed" else json.dumps(body)).encode(),
            headers={
                "content-type": "application/json",
                "x-request-id": "chain-rid",
                "retry-after": "2",
            },
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
        deps = dict(
            adapters=[a1, a2],
            http=http,
            env={
                "FAKE_SYSTEMONE_API_KEY": "synthetic",
                "OPENAI_API_KEY": "synthetic",
            },
            now=lambda: clock,
            hook_ids=u.HookIds(
                input="conformance/input-1",
                clock="conformance/clock-1",
                transport="conformance/transport-1",
                prepare="conformance/prep-1" if "prepareClock" in v else None,
            ),
        )
        if "defaultDeadline" in v:
            deps["deadline_ms"] = v["defaultDeadline"]
        emitted = u.create_policy_client(**deps).emit(d, policy)
        lock = u.create_execution_lock(emitted)
        sdk_identities.append(
            {
                "hash": emitted.hash,
                "behaviors": to_json(emitted.document)["behaviors"],
                "pins": to_json(emitted.document)["pins"],
            }
        )
        client = u.create_policy_client(
            **deps,
            mode="dev" if v.get("dev") else "prod",
            registrations=[u.PolicyBoundRegistration(d, policy, lock)],
        )
        cancel = asyncio.Event()
        if v.get("cancel"):
            cancel.set()
        call_policy = replace(policy, capture_raw=True) if v.get("mutatePolicy") else policy
        # Execute the raw-string registration with the equivalent public enum.
        if v["id"] in ("network_fallback", "auth_stop"):
            call_policy = replace(call_policy, on=(u.FailureReason.PROVIDER_UNAVAILABLE,))
        options = {"deadline_ms": v["callDeadline"]} if "callDeadline" in v else {}
        client.explain(d, {}, call_policy, **options)
        assert calls == 0, "explain must be hypothetical"
        clock = 0
        r = await client.decide(d, {}, call_policy, cancel=cancel, **options)
    actual = {
        "calls": calls,
        "outcomes": [x.outcome for x in r.attempts],
        "error": None if r.error is None else r.error.type,
    }
    if v.get("cost"):
        actual.update(
            reserved=r.attempts[-1].cost.reserved_after,
            unknown=r.attempts[-1].cost.unknown_after,
        )
    assert actual == v["expected"], (v["id"], actual)
    assert r.ok == (v["expected"]["error"] is None)
    if v["id"] == "preparation_expiry":
        assert all(not x.timing.dispatch_started for x in r.attempts)
    observations.append({"id": "chain/" + v["id"], **actual})


async def chains():
    for v in json.loads((ROOT / "conformance/chains.json").read_text())["cases"]:
        await chain_case(v)
    v = next(c for c in CASES if c["id"] == "conditional_unavailable")
    for enabled in (False, True):

        def handler(req):
            return httpx.Response(200, json=v["nativeReply"]["body"])

        r = await execute(
            from_json(DecisionRequest, v["request"]),
            handler,
            enabled,
            ("level",) if enabled else (),
            cutoff=0,
        )
        assert not r.ok
        assert r.error.type == ("acceptance_failed" if enabled else "nonconformant_response")
        if enabled:
            assert r.envelope.outcomes[0].status == "abstained"
            assert r.envelope.outcomes[0].answer.confidence.value is None
        observations.append({"id": "sentinel/" + str(enabled).lower(), "error": r.error.type})


async def compatibility():
    request = from_json(DecisionRequest, next(c for c in CASES if c["id"] == "decisions_binary_request")["request"])
    for id in ("json", "duplicate_escaped"):
        data, headers = wire_body(id, "decisions")

        class PostOnly:
            def __init__(self, data, headers):
                self.calls = 0
                self.data, self.headers = data, headers

            async def post(self, url, **options):
                self.calls += 1
                assert options["follow_redirects"] is False
                return httpx.Response(200, content=self.data, headers=self.headers)

        http = PostOnly(data, headers)
        definition, policy, adapter = setup(request)
        deps = dict(
            adapters=[adapter],
            http=http,
            env={"OPENAI_API_KEY": "synthetic"},
            now=lambda: 0,
            hook_ids=u.HookIds(
                input="conformance/input-1",
                clock="conformance/clock-1",
                transport="conformance/transport-1",
            ),
        )
        lock = u.create_execution_lock(u.create_policy_client(**deps).emit(definition, policy))
        client = u.create_policy_client(
            **deps,
            mode="prod",
            registrations=[u.PolicyBoundRegistration(definition, policy, lock)],
        )
        result = await client.decide(definition, {}, policy)
        assert http.calls == 1
        assert result.ok == (id == "json")
        if not result.ok:
            assert result.error.type == "nonconformant_response"
    request = from_json(DecisionRequest, next(c for c in CASES if c["id"] == "systemone_binary_request")["request"])
    _, _, adapter = setup(request)
    async with httpx.AsyncClient(
        transport=httpx.MockTransport(
            lambda req: httpx.Response(200, content=b'{"key":1,"key":2}', headers={"content-type": "text/plain"})
        )
    ) as http:
        reply = await adapter.send(
            WireRequest("synthetic", "systemone", "/v1/systemone", "https://example.invalid/v1/systemone", {}),
            SendIO("synthetic", None, http=http),
        )
        assert reply.body == {"key": 2}
        assert not http.is_closed
    observations.append({"id": "legacy/permissive", "body": reply.body})


async def choice_order(built_in=False):
    for case in WIRE["choiceOrder"]:
        for family in ("systemone", "decisions"):
            source = deepcopy(next(c["request"] for c in CASES if c["id"] == family + "_choice_request"))
            source["questions"][0]["options"] = deepcopy(case["options"])
            request = from_json(DecisionRequest, source)
            original = to_json(request)
            probabilities = {p["value"]: p["probability"] for p in case["probabilities"]}

            def handler(req):
                if family == "systemone":
                    assert b'"criteria":' + case["criteriaBytes"].encode() in req.content
                else:
                    assert json.loads(req.content)["questions"][0]["choices"] == [
                        {"value": o["id"], "description": o["description"]} for o in case["options"]
                    ]
                answer = {
                    "type": "choice",
                    "choice": case["selected"],
                    "confidence": 0.7,
                }
                answers = (
                    {"route": {**answer, "probabilities": probabilities}}
                    if family == "systemone"
                    else [
                        {
                            **answer,
                            "name": "route",
                            "probabilities": case["probabilities"],
                        }
                    ]
                )
                model = PROVIDER_CONTROLS[family]["reportedModel"] if built_in else request.model
                return httpx.Response(
                    200,
                    json={
                        "model": model,
                        "answers": answers,
                        "usage": {"input_tokens": 1, "output_tokens": 0},
                    },
                )

            result = await (execute_built_in(request, handler) if built_in else execute(request, handler))
            assert to_json(request) == original
            assert result.ok
            assert len(result.attempts) == 1
            answer = to_json(result.envelope)["outcomes"][0]["answer"]
            assert answer["selectedOptionId"] == case["selected"]
            assert answer["distribution"] == [
                {"optionId": o["id"], "probability": probabilities[o["id"]]} for o in case["options"]
            ]
            observations.append(
                {
                    "id": ("built-in/" if built_in else "") + "choice-order/" + family + "/" + case["id"],
                    "sentOptionIds": [o["id"] for o in case["options"]],
                    "selectedOptionId": answer["selectedOptionId"],
                    "distribution": answer["distribution"],
                }
            )


async def validation_origins():
    fixtures = json.loads((ROOT / "conformance/chains.json").read_text())
    for case in fixtures["validationOrigins"]:
        question_id = case["question"]
        targets = []
        for family in ("decisions", "systemone"):
            raw = deepcopy(next(c["request"] for c in CASES if c["id"] == family + "_binary_request"))
            raw["questions"][0].update(
                id=question_id, criteria={"yes": "Urgent", "no": "Routine"} if case["separateCriteria"] else None
            )
            targets.append(setup(from_json(DecisionRequest, raw)))
        definition = replace(
            targets[0][0],
            tiers=tuple(d.tiers[0] for d, _, _ in targets),
            prepare=(lambda _: case["prepared"]) if "prepared" in case else None,
        )
        policy = u.RoutingPolicy(tuple(p.targets[0] for _, p, _ in targets), skip_unsupported=case["skip"])
        sent = []

        def handler(req):
            family = req.url.path.rsplit("/", 1)[-1]
            sent.append(family)
            answers = (
                [
                    {
                        "name": question_id,
                        "type": "predicate",
                        "probability": 0.9,
                    }
                ]
                if family == "decisions"
                else {question_id: {"type": "noul", "noul": 0.9}}
            )
            return httpx.Response(
                200,
                json={
                    "model": json.loads(req.content)["model"],
                    "answers": answers,
                    "usage": {"input_tokens": 1, "output_tokens": 0},
                },
            )

        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
            client = u.create_policy_client(
                adapters=[a for _, _, a in targets],
                http=http,
                env={"FAKE_SYSTEMONE_API_KEY": "synthetic", "OPENAI_API_KEY": "synthetic"},
            )
            result = await client.decide(definition, {}, policy)
        actual = {
            "sent": sent,
            "outcomes": [a.outcome for a in result.attempts],
            "error": result.error.type if result.error else None,
        }
        assert actual == {k: case[k] for k in actual}, (case["id"], actual)
        observations.append({"id": "validation-origin/" + case["id"], **actual})


async def repeated_decisions(fallback):
    ticket = {"text": "I was charged twice."}
    probabilities = {
        "billing": 0.8,
        "technical": 0.15,
        "fraud": 0.05,
    }
    question = u.ChoiceQuestion(
        id="team",
        instructions="Choose a support team.",
        options=(
            u.QuestionOption("billing", "Payments"),
            u.QuestionOption("technical", "Technical issues"),
            u.QuestionOption("fraud", "Suspected fraud"),
        ),
    )
    families = ("systemone", "decisions") if fallback else ("systemone",)
    targets = [
        setup(
            DecisionRequest(
                family,
                "jev-fixture" if family == "systemone" else "decisions-fixture",
                ticket,
                (question,),
                "strict",
                False,
            )
        )
        for family in families
    ]
    definition = u.define_decision(
        contract="support.triage",
        tiers=[d.tiers[0] for d, _, _ in targets],
        input=targets[0][0].input,
        questions=[question],
    )
    routing = u.RoutingPolicy(
        tuple(policy.targets[0] for _, policy, _ in targets),
        on=(u.FailureReason.PROVIDER_UNAVAILABLE,) if fallback else (),
    )
    sent = []

    async def send(req):
        family = req.url.path.rsplit("/", 1)[-1]
        sent.append((family, req.content))
        body = json.loads(req.content)
        state = body["state"] if family == "systemone" else body["input"][0]["content"][0]["data"]
        assert state == ticket
        if fallback and len(sent) == 1:
            return httpx.Response(529, json={})
        choice = {
            "type": "choice",
            "choice": "billing",
            "confidence": 0.65,
        }
        answers = (
            {"team": {**choice, "probabilities": probabilities}}
            if family == "systemone"
            else [
                {
                    **choice,
                    "name": "team",
                    "probabilities": [
                        {"value": value, "probability": probability} for value, probability in probabilities.items()
                    ],
                }
            ]
        )
        return httpx.Response(
            200,
            json={
                "model": body["model"],
                "answers": answers,
                "usage": {"input_tokens": 8, "output_tokens": 0},
            },
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(send)) as http:
        options = dict(
            routing=routing,
            http=http,
            adapters=[adapter for _, _, adapter in targets],
            now=lambda: 0,
            env={"FAKE_SYSTEMONE_API_KEY": "synthetic", "OPENAI_API_KEY": "synthetic"},
            hook_ids=u.HookIds(
                input="conformance/input-1",
                clock="conformance/clock-1",
                transport="conformance/transport-1",
            ),
        )
        emitted = u.UrimClient(**options).emit(definition)
        lock = u.create_execution_lock(emitted)
        sdk_identities.append(
            {
                "hash": emitted.hash,
                "behaviors": to_json(emitted.document["behaviors"]),
                "pins": to_json(emitted.document["pins"]),
            }
        )
        client = u.UrimClient(
            **options,
            mode="prod",
            registrations=[u.UrimRegistration(definition, lock)],
        )

        async def decide():
            return await client.decide(definition, ticket)

        def verify(case, results, expected_sends, expected_attempts):
            assert [family for family, _ in sent] == expected_sends
            answers = []
            for result, attempts in zip(results, expected_attempts, strict=True):
                assert result.ok, result.error
                assert result.envelope.contract.id == "support.triage"
                assert result.envelope.contract.hash == lock.contract.hash
                assert [attempt.outcome for attempt in result.attempts] == attempts
                (outcome,) = result.envelope.outcomes
                assert isinstance(outcome, AnsweredQuestion) and outcome.id == "team"
                assert isinstance(outcome.answer, ChoiceAnswer) and outcome.answer.selected_option_id == "billing"
                answers.append(to_json(outcome.answer))
            assert answers[0] == answers[1]
            assert client.emit(definition).hash == lock.contract.hash
            observations.append(
                {
                    "id": "dispatch/" + case,
                    "sends": expected_sends,
                    "attempts": expected_attempts,
                    "answers": answers,
                    "lock": lock.contract.hash,
                }
            )

        if fallback:
            first, second = await decide(), await decide()
            verify(
                "fallback-then-new-call",
                (first, second),
                ["systemone", "decisions", "systemone"],
                [["provider_unavailable", "ok"], ["ok"]],
            )
            assert first.envelope.fallback.reason == "provider_unavailable"
            assert second.envelope.fallback is None
            return
        sequential = (await decide(), await decide())
        verify("sequential", sequential, ["systemone", "systemone"], [["ok"], ["ok"]])
        assert sent[0][1] == sent[1][1]
        sent.clear()
        concurrent = await asyncio.gather(decide(), decide())
        verify("concurrent", concurrent, ["systemone", "systemone"], [["ok"], ["ok"]])
        assert sent[0][1] == sent[1][1]


def control_target(family, control, max_choices, max_levels, support="supported", *, max_questions=2):
    provider, selector, endpoint = (control[k] for k in ("provider", "selector", "endpoint"))
    capability = u.CapabilityProfile(
        id="offline-control",
        revision="1",
        profile="urim/poc-1",
        adapter_revision="urim/request-1",
        provider=provider,
        family=family,
        model=selector,
        endpoint=endpoint,
        api_version=None,
        feature_headers={},
        support=support,
        question_kinds=("binary", "choice", "ordinal"),
        max_questions=max_questions,
        max_choice_options=max_choices,
        max_ordinal_levels=max_levels,
        sources=(control["source"],),
    )
    return u.RoutingTarget(f"{provider}/{selector}@fixture-1", capability, endpoint=endpoint)


async def execute_built_in(request, handler, control=None, support="supported", *, image_field=None):
    control = PROVIDER_CONTROLS[request.family] if control is None else control
    provider, selector, endpoint = (control[k] for k in ("provider", "selector", "endpoint"))
    definition = u.define_decision(
        contract="provider.controls",
        tiers=[{"provider": provider, "model": selector}],
        input=u.json_schema_adapter({"type": "object"}, lambda value: []),
        image_field=image_field,
        questions=request.questions,
    )
    limits = (5, 4) if provider == "liquid" else (3, 3)
    routing = u.RoutingPolicy(
        (control_target(request.family, control, *limits, support=support),),
        acceptance=request.acceptance,
        capture_raw=request.capture_raw,
    )

    def send(native_request):
        assert str(native_request.url) == endpoint
        assert native_request.headers["authorization"] == "Bearer mock-" + provider
        assert json.loads(native_request.content)["model"] == selector
        return handler(native_request)

    async with httpx.AsyncClient(transport=httpx.MockTransport(send)) as http:
        client = u.UrimClient(
            routing=routing,
            env={control["credentialEnv"]: "mock-" + provider},
            http=http,
        )
        return await client.decide(definition, request.state)


async def built_in_controls():
    await choice_order(built_in=True)
    for control in PROVIDER_CONTROLS.values():
        selector, reported_model = control["selector"], control["reportedModel"]
        for vector in control["pocVectors"]:
            case_id = vector["result"]
            case = next(case for case in CASES if case["id"] == case_id)
            wire = next(case for case in CASES if case["id"] == vector["request"]) if "request" in vector else None
            request = from_json(DecisionRequest, (wire or case)["request"])
            expected, native_reply = case["expected"], case.get("nativeReply")
            sent = None

            def handler(native_request):
                nonlocal sent
                assert sent is None, case_id
                sent = json.loads(native_request.content)
                if native_reply is None:
                    return httpx.Response(401, json={})
                return httpx.Response(native_reply["status"], json={**native_reply["body"], "model": reported_model})

            result = await execute_built_in(request, handler)
            error = None if result.error is None else result.error.type
            projection = projected(result)
            if wire is not None:
                assert sent == {**wire["expected"]["wire"]["body"], "model": selector}, wire["id"]
            if expected["kind"] == "error":
                assert error == expected["type"], case_id
                assert (sent is None) == (expected["type"] == "invalid_definition"), case_id
            else:
                assert sent is not None, case_id
                assert projection == {
                    **expected["projection"],
                    "modelIdentity": {
                        "requested": selector,
                        "returned": reported_model,
                        "resolved": None,
                    },
                }, case_id
                assert result.ok == (expected["projection"]["acceptance"]["status"] != "rejected"), case_id
            assert len(result.attempts) == (0 if sent is None else 1), case_id
            observations.append(
                {
                    "id": "built-in/" + case_id,
                    "calls": len(result.attempts),
                    "projection": projection,
                    "error": error,
                }
            )


async def lifecycle_controls(question):
    fixture = json.loads((ROOT / "conformance/model-lifecycle.json").read_text())
    for provider, model, hint in fixture["inactive"]:
        active = fixture["catalog"][provider][0]
        for route in ("explicit", "default", "fallback"):
            models = [active, model] if route == "fallback" else [model]
            targets = []
            for selector in models:
                scope = {
                    "provider": provider,
                    "selector": selector,
                    "endpoint": DESCRIPTORS[provider].url,
                    "source": DESCRIPTORS[provider].sources[0],
                }
                targets.append(control_target("systemone", scope, 3, 4))
            definition = u.define_decision(
                contract="support.triage",
                tiers=[{"provider": provider, "model": name} for name in models],
                input=u.json_schema_adapter({"type": "object"}, lambda value: []),
                questions=[question],
            )
            routing = {"targets": to_json(tuple(targets))}
            if route != "explicit":
                routing["selection"] = {
                    "rules": [],
                    "otherwise": targets[0].tier_id,
                    "onFailure": [
                        {"reason": "provider_unavailable", "tierId": t.tier_id} for t in targets[1:]
                    ],
                }
            calls = 0

            def respond(_):
                nonlocal calls
                calls += 1
                return httpx.Response(503, json={})

            async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as http:
                client = u.UrimClient(
                    routing=u.RoutingPolicy.from_json(routing),
                    credentials={provider: "mock"},
                    http=http,
                )
                plan = client.explain(definition, {})
                result = await client.decide(definition, {})
            name = f"lifecycle/{provider}/{model}/{route}"
            assert calls == 0 and not result.attempts, (name, calls)
            for checked in (plan, result):
                assert checked.error.type == "invalid_definition" and hint in checked.error.message, name
            observations.append(
                {
                    "id": name,
                    "calls": calls,
                    "error": result.error.type,
                }
            )
    for provider, revision in fixture["adapterRevisions"].items():
        assert http_adapter(DESCRIPTORS[provider]).revision == revision, provider
    for name, models in fixture["catalog"].items():
        provider = PROVIDER_CONTROLS["systemone"]["provider"] if name == "jev" else name
        assert list(u.decision_models(provider)) == models


async def liquid_controls():
    selector = LIQUID["selector"]
    control = {
        "provider": "liquid",
        "selector": selector,
        "endpoint": LIQUID["endpoint"],
        "credentialEnv": "LIQUID_API_KEY",
        "source": LIQUID["source"],
    }
    state = {"text": "I was charged twice."}

    def request(question):
        return from_json(
            DecisionRequest,
            {
                "family": "systemone",
                "model": selector,
                "state": state,
                "questions": [question],
                "acceptance": "strict",
                "captureRaw": True,
            },
        )

    for case in LIQUID["cases"]:
        case_id, question, body, selected = (case[k] for k in ("id", "question", "reply", "selected"))
        calls = 0

        def handle(native_request):
            nonlocal calls
            calls += 1
            wire = json.loads(native_request.content)["questions"][question["id"]]
            if question["kind"] == "ordinal":
                assert wire["criteria"] == [option["description"] for option in question["levels"]]
            return httpx.Response(200, json=body)

        result = await execute_built_in(request(question), handle, control)
        error = result.error.type if result.error else None
        assert error == ("nonconformant_response" if selected is None else None), (case_id, result.error)
        assert calls == 1, case_id
        if selected is not None:
            envelope = to_json(result.envelope)
            answer = envelope["outcomes"][0]["answer"]
            assert answer["selectedOptionId"] == selected
            assert answer["nativeValue"] == case["nativeValue"]
            if question["kind"] != "binary":
                native_answer = body["answers"][question["id"]]
                declared = question["options"] if question["kind"] == "choice" else question["levels"]
                assert answer["distribution"] == [
                    {
                        "optionId": item["id"],
                        "probability": native_answer["probabilities"][
                            item["id"] if question["kind"] == "choice" else str(index)
                        ],
                    }
                    for index, item in enumerate(declared)
                ]
                assert answer["confidence"]["nativeValue"] == native_answer["confidence"]
            assert envelope["raw"] == body
            assert envelope["modelIdentity"] == {
                "requested": selector,
                "returned": selector,
                "resolved": None,
            }
        else:
            assert "distribution does not sum to one" in result.error.message
        observations.append(
            {
                "id": "liquid/" + case_id,
                "calls": calls,
                "projection": projected(result),
                "error": error,
            }
        )

    native, body = LIQUID["preparedTriageRequest"], LIQUID["syntheticTriageReply"]
    prepared = (json.dumps(native, ensure_ascii=False, indent=2) + "\n").encode()
    assert sha256(prepared).hexdigest() == LIQUID["preparedTriageSha256"]
    team = native["questions"]["team"]
    question = u.ChoiceQuestion(
        id="team",
        instructions=team["instructions"],
        options=tuple(u.QuestionOption(id, description) for id, description in team["criteria"].items()),
    )
    current = json.loads((ROOT / "conformance/model-lifecycle.json").read_text())
    await lifecycle_controls(question)
    for model in current["catalog"]["liquid"]:
        for fmt, photo in {"text": None, **current["photos"]}.items():
            sent = []

            def respond(req):
                sent.append(json.loads(req.content))
                return httpx.Response(200, json={**body, "model": model})

            triage = replace(
                request(to_json(question)),
                model=model,
                state={**state, "photo": photo} if photo else state,
            )
            result = await execute_built_in(
                triage, respond, {**control, "selector": model}, image_field="photo" if photo else None
            )
            name = f"liquid/{model}/{fmt}"
            assert result.ok, (name, result.error)
            expected = {**native, "model": model}
            if photo:
                expected["images"] = [photo]
            assert sent == [expected], name
            assert result.envelope.outcomes[0].answer.selected_option_id == "billing", name
            observations.append(
                {
                    "id": name,
                    "calls": len(sent),
                    "projection": projected(result),
                }
            )
    jev_control = PROVIDER_CONTROLS["systemone"]
    controls = (jev_control, PROVIDER_CONTROLS["decisions"], control)
    jev, openai, liquid = (
        control_target(family, entry, 3, 4)
        for family, entry in zip(("systemone", "decisions", "systemone"), controls, strict=True)
    )
    definition = u.define_decision(
        contract="support.triage",
        tiers=[{"provider": entry["provider"], "model": entry["selector"]} for entry in controls],
        input=u.json_schema_adapter({"type": "object"}, lambda value: []),
        questions=[question],
    )
    routing = {
        "targets": to_json((jev, openai, liquid)),
        "selection": {
            "rules": [
                {
                    "id": "highVolume",
                    "field": "callsPerMinute",
                    "atLeast": 500,
                    "tierId": liquid.tier_id,
                }
            ],
            "otherwise": jev.tier_id,
            "onFailure": [{"reason": "provider_unavailable", "tierId": openai.tier_id}],
        },
    }
    for route in LIQUID["triageRoutes"]:
        rate, status, expected = (route[k] for k in ("rate", "status", "expected"))
        sent = []

        def handle(native_request):
            target = next(entry for entry in controls if entry["endpoint"] == str(native_request.url))
            sent.append("jev" if target is jev_control else target["provider"])
            if target is control:
                assert json.loads(native_request.content) == native
                criteria = json.dumps(team["criteria"], ensure_ascii=False, separators=(",", ":")).encode()
                assert b'"criteria":' + criteria in native_request.content
                assert native_request.headers["authorization"] == "Bearer explicit-liquid"
                if status != 200:
                    return httpx.Response(status, json={})
            answer = body["answers"]["team"]
            answers = (
                [
                    {
                        **answer,
                        "name": "team",
                        "probabilities": [{"value": k, "probability": v} for k, v in answer["probabilities"].items()],
                    }
                ]
                if target["provider"] == "openai"
                else body["answers"]
            )
            return httpx.Response(
                200,
                json={
                    **body,
                    "model": target.get("reportedModel", selector),
                    "answers": answers,
                },
            )

        async with httpx.AsyncClient(transport=httpx.MockTransport(handle)) as http:
            client = u.UrimClient(
                routing=routing,
                http=http,
                env={entry["credentialEnv"]: "mock-" + entry["provider"] for entry in controls},
                credentials={"liquid": "explicit-liquid"},
            )
            result = await client.decide(definition, native["state"], routing_context={"callsPerMinute": rate})
        error = result.error.type if result.error else None
        assert error == ("auth" if status == 401 else None)
        assert sent == expected
        attempts = [attempt.outcome for attempt in result.attempts]
        assert attempts == (["provider_unavailable", "ok"] if status == 503 else ["auth" if status == 401 else "ok"])
        answer = to_json(result.envelope)["outcomes"][0]["answer"] if result.ok else None
        if status != 401:
            assert answer["selectedOptionId"] == "billing"
        observations.append(
            {
                "id": f"liquid/triage/{rate}/{status}",
                "sent": sent,
                "attempts": attempts,
                "answer": answer,
                "error": error,
            }
        )

    def denied(_):
        raise AssertionError("An unknown capability must never dispatch")

    binary = next(case["question"] for case in LIQUID["cases"] if case["id"] == "documented-binary")
    held = await execute_built_in(request(binary), denied, control, "unknown")
    assert held.error.type == "invalid_definition" and not held.attempts
    observations.append(
        {
            "id": "liquid/unknown-capability",
            "calls": 0,
            "error": held.error.type,
        }
    )


async def perplexity_controls():
    state = PERPLEXITY["request"]["state"]
    questions = PERPLEXITY["request"]["questions"]
    jev = PROVIDER_CONTROLS["systemone"]
    fallback = control_target("systemone", jev, 3, 3, max_questions=3)
    input_schema = u.json_schema_adapter({"type": "object"}, lambda value: [])

    for scenario in PERPLEXITY["cases"]:
        selector, status = scenario["selector"], scenario["http"]
        primary = control_target(
            "systemone",
            {
                "provider": "perplexity",
                "selector": selector,
                "endpoint": PERPLEXITY["endpoint"],
                "source": PERPLEXITY["source"],
            },
            3,
            3,
            max_questions=3,
        )
        routing = u.RoutingPolicy((primary, fallback), on=("provider_unavailable",), capture_raw=True)
        tiers = [{"provider": "perplexity", "model": selector}, {"provider": jev["provider"], "model": jev["selector"]}]
        definition = u.define_decision(
            contract="product.review",
            input=input_schema,
            tiers=tiers,
            questions=[question_from_json(question) for question in questions],
        )
        sent = []

        def handle(native_request):
            url = str(native_request.url)
            first = url == PERPLEXITY["endpoint"]
            assert url == (PERPLEXITY["endpoint"] if first else jev["endpoint"])
            sent.append("perplexity" if first else "jev")
            assert native_request.headers["authorization"] == ("Bearer mock-perplexity" if first else "Bearer mock-jev")
            assert json.loads(native_request.content) == {
                "model": selector if first else jev["selector"],
                "state": state,
                "questions": PERPLEXITY["wireQuestions"],
            }
            headers = {"x-request-id": "mock-decider-request"}
            if first and status != 200:
                return httpx.Response(status, json={}, headers=headers)
            body = {"answers": PERPLEXITY["answers"]}
            model = scenario.get("reportedModel") if first else jev["reportedModel"]
            if model is not None:
                body["model"] = model
            if not scenario.get("omitUsage"):
                body["usage"] = PERPLEXITY["usage"]
            return httpx.Response(200, json=body, headers=headers)

        async with httpx.AsyncClient(transport=httpx.MockTransport(handle)) as http:
            client = u.UrimClient(
                routing=routing,
                env={"PERPLEXITY_API_KEY": "mock-perplexity", jev["credentialEnv"]: "mock-jev"},
                http=http,
            )
            result = await client.decide(definition, state)
        attempts = [attempt.outcome for attempt in result.attempts]
        assert attempts == scenario["expected"], (scenario["id"], result.error)
        assert sent == (["perplexity", "jev"] if status == 503 else ["perplexity"])
        assert result.ok == (scenario["expected"][-1] == "ok")
        projection = projected(result)
        if result.ok:
            assert projection["modelIdentity"] == {
                "requested": jev["selector"] if status == 503 else selector,
                "returned": jev["reportedModel"] if status == 503 else scenario["reportedModel"],
                "resolved": None,
            }
            assert to_json(result.attempts[-1].projection)["modelIdentity"] == projection["modelIdentity"]
            assert to_json(result.envelope)["raw"]["model"] == projection["modelIdentity"]["returned"]
            assert [(o["id"], o["answer"]["selectedOptionId"]) for o in projection["outcomes"]] == [
                ("defect", "yes"),
                ("sentiment", "mixed"),
                ("severity", "unusable"),
            ]
            _, sentiment, severity = [o["answer"] for o in projection["outcomes"]]
            assert sentiment["distribution"] == [
                {
                    "optionId": option["id"],
                    "probability": PERPLEXITY["answers"]["sentiment"]["probabilities"][option["id"]],
                }
                for option in questions[1]["options"]
            ]
            assert severity["nativeValue"] == PERPLEXITY["answers"]["severity"]["score"]
            assert severity["distribution"] == [
                {"optionId": level["id"], "probability": PERPLEXITY["answers"]["severity"]["probabilities"][str(index)]}
                for index, level in enumerate(questions[2]["levels"])
            ]
            assert projection["usage"] == {"inputTokens": 367, "outputTokens": 3}
            reason = result.envelope.fallback.reason if result.envelope.fallback else None
            assert reason == ("provider_unavailable" if status == 503 else None)
        if status != 200:
            assert result.attempts[0].error.request_id == "mock-decider-request"
        observations.append(
            {
                "id": "perplexity/" + scenario["id"],
                "sent": sent,
                "attempts": attempts,
                "projection": projection,
                "error": result.error.type if result.error else None,
            }
        )

    try:
        u.define_decision(
            contract="product.review",
            input=input_schema,
            tiers=[{"provider": "perplexity", "model": PERPLEXITY["cases"][0]["selector"]}],
            questions=[
                {
                    "id": "evidence",
                    "kind": "locate",
                    "instructions": "Find the fault report.",
                }
            ],
        )
    except u.UrimError as error:
        assert error.type == "invalid_definition" and "unsupported kind" in str(error)
    else:
        raise AssertionError("Locate needs a separately reviewed capability")
    try:
        u.RoutingPolicy.from_json({"targets": to_json([fallback]), "mode": "web_grounding"})
    except u.UrimError as error:
        assert error.type == "invalid_definition"
    else:
        raise AssertionError("Web grounding must be rejected by the ungrounded client")


async def sagemaker_controls():
    region, endpoint_name, endpoint, model = (SAGEMAKER[key] for key in ("region", "endpointName", "endpoint", "model"))
    state = SAGEMAKER["state"]
    pinned = SAGEMAKER["pinnedTriage"]
    for name in ("request", "reply"):
        assert sha256(pinned[name + "Body"].encode()).hexdigest() == pinned[name + "Sha256"]
    triage_state = json.loads(pinned["requestBody"])["state"]
    calls, streams = [], []
    scenario = None

    class ServiceError(Exception):
        def __init__(self, code, status, original_status):
            super().__init__("synthetic-sensitive-sdk-detail")
            self.response = {
                "Error": {"Code": code, "Message": "synthetic-sensitive-sdk-detail"},
                "ResponseMetadata": {"HTTPStatusCode": status, "RequestId": "fixture-invoke-id"},
                "OriginalStatusCode": original_status,
            }

    class ReadTimeoutError(Exception):
        pass

    class Stream(BytesIO):
        def read(self, amount=-1):
            assert 0 < amount <= 65536
            if scenario["id"] == "read-timeout" and self.tell():
                raise ReadTimeoutError("synthetic-sensitive-sdk-detail")
            return super().read(min(amount, 7) if scenario["id"] in ("pinned-triage", "read-timeout") else amount)

    def invoke_endpoint(invocation, configured_region):
        assert configured_region == region
        calls.append(invocation["EndpointName"])
        assert invocation["EndpointName"] == endpoint_name
        assert invocation["ContentType"] == invocation["Accept"] == "application/json"
        wire = invocation["Body"]
        if scenario["id"] == "pinned-triage":
            assert wire == pinned["requestBody"].encode()
        else:
            assert json.loads(wire) == {"state": state, "questions": SAGEMAKER["wireQuestions"]}
            assert b'"criteria":' + SAGEMAKER["rawChoiceCriteria"].encode() in wire
        if "code" in scenario:
            raise ServiceError(scenario["code"], scenario["status"], scenario.get("originalStatusCode"))
        reply = deepcopy(SAGEMAKER["reply"])
        if scenario["id"] == "wrong-model":
            reply["model"] = "unreviewed-checkpoint"
        if scenario["id"] == "missing-usage":
            del reply["usage"]
        if scenario["id"] == "unknown-choice":
            reply["answers"]["team"]["choice"] = "unknown"
        if scenario["id"] == "wrong-legend":
            reply["answers"]["severity"]["legend"]["0"] = "High"
        if scenario["id"] == "four-decimal-rounding":
            reply["answers"]["team"]["probabilities"] = {
                "10": 0.3334,
                "2": 0.3334,
                "1": 0.3333,
            }
        if scenario["id"] == "out-of-bound-distribution":
            reply["answers"]["team"]["probabilities"]["10"] = 1.0001
        if scenario["id"] == "oversized-body":
            content = b" " * (4 * 1024 * 1024 + 1)
        elif scenario["id"] == "duplicate-members":
            content = b'{"a":1,"a":2}'
        elif scenario["id"] == "pinned-triage":
            content = pinned["replyBody"].encode()
        elif scenario["id"] == "truncated-body":
            content = json.dumps(reply).encode()[:-1]
        else:
            content = json.dumps(reply).encode()
        stream = Stream(content)
        streams.append(stream)
        return {
            "Body": stream,
            "ContentType": "text/plain" if scenario["id"] == "wrong-media" else "application/json",
            "ResponseMetadata": {"HTTPStatusCode": 200, "RequestId": "fixture-invoke-id"},
        }

    setup = {
        "region": region,
        "endpoint_name": endpoint_name,
        "invoke_endpoint": invoke_endpoint,
    }
    adapter = adapters.sagemaker_decider(**setup, deployment_id="fixture-account/container-revision-1")
    assert adapter.endpoint == endpoint
    definition = u.define_decision(
        contract="payments.review",
        tiers=[{"provider": "aws", "model": model}],
        input=u.json_schema_adapter({"type": "object"}, lambda value: []),
        questions=[question_from_json(question) for question in SAGEMAKER["questions"]],
    )
    triage = u.define_decision(
        contract="support.triage",
        tiers=[{"provider": "aws", "model": model}],
        input=definition.input,
        questions=[question_from_json(question) for question in pinned["questions"]],
    )
    target = control_target(
        "systemone",
        {
            "provider": "aws",
            "selector": model,
            "endpoint": endpoint,
            "source": SAGEMAKER["source"],
        },
        3,
        3,
        max_questions=3,
    )
    routing = u.RoutingPolicy((target,), capture_raw=True)
    options = {
        "adapters": [adapter],
        "routing": routing,
        "env": {},
        "hook_ids": u.HookIds(input="sagemaker-fixture-input-1"),
    }
    dev = u.UrimClient(**options)
    registrations = []
    for item in (definition, triage):
        emitted = dev.emit(item)
        document = to_json(emitted.document)
        sdk_identities.append(
            {
                "hash": emitted.hash,
                "behaviors": document["behaviors"],
                "pins": document["pins"],
            }
        )
        registrations.append(u.UrimRegistration(item, u.create_execution_lock(emitted)))
    registration, registered_triage = registrations
    client = u.UrimClient(
        **options,
        mode="prod",
        registrations=[registration, registered_triage],
    )
    try:
        u.UrimClient(
            **{
                **options,
                "mode": "prod",
                "registrations": [registration],
                "adapters": [adapters.sagemaker_decider(**setup, deployment_id="other-deployment")],
            }
        )
    except u.UrimError as error:
        assert error.type == "lock_violation"
    else:
        raise AssertionError("The lock must bind the deployment")

    for scenario in SAGEMAKER["cases"]:
        before = len(calls)
        is_pinned = scenario["id"] == "pinned-triage"
        result = await (client.decide(triage, triage_state) if is_pinned else client.decide(definition, state))
        assert len(calls) - before == 1
        assert [attempt.outcome for attempt in result.attempts] == [scenario["expected"]], scenario["id"]
        assert "synthetic-sensitive-sdk-detail" not in json.dumps(to_json(result))
        assert all(stream.closed for stream in streams)
        if result.ok:
            envelope = to_json(result.envelope)
            assert envelope["requestIds"][target.tier_id] == "fixture-invoke-id"
            assert envelope["modelIdentity"] == {
                "requested": model,
                "returned": model,
                "resolved": None,
            }
            selected = ["billing", "yes", "mid"] if is_pinned else ["yes", "10", "high"]
            assert [outcome["answer"]["selectedOptionId"] for outcome in envelope["outcomes"]] == selected
            assert envelope["outcomes"][2]["answer"]["nativeValue"] == (1.125 if is_pinned else 1.6)
            assert envelope["raw"] == (json.loads(pinned["replyBody"]) if is_pinned else SAGEMAKER["reply"])
        elif "code" in scenario:
            assert result.error.request_id == "fixture-invoke-id"
            assert result.error.status == scenario["status"]
            if "originalStatusCode" in scenario:
                assert str(scenario["originalStatusCode"]) in result.error.message
        observations.append(
            {
                "id": "sagemaker/" + scenario["id"],
                "projection": projected(result),
                "error": result.error.type if result.error else None,
                "calls": len(calls) - before,
            }
        )

    wrong_endpoint = endpoint.replace("us-east-2", "us-east-1")
    wrong_target = replace(
        target, endpoint=wrong_endpoint, capability=replace(target.capability, endpoint=wrong_endpoint)
    )
    misplaced = u.UrimClient(**{**options, "routing": u.RoutingPolicy((wrong_target,))})
    before = len(calls)
    failure = await misplaced.decide(definition, state)
    assert failure.error.type == "invalid_definition"
    assert len(calls) == before
    observations.append(
        {
            "id": "sagemaker/endpoint-mismatch",
            "calls": 0,
            "error": failure.error.type,
        }
    )

    jev = PROVIDER_CONTROLS["systemone"]
    backup = control_target("systemone", jev, 3, 3, max_questions=3)
    fallback_definition = u.define_decision(
        contract=definition.contract,
        input=definition.input,
        questions=definition.questions,
        tiers=[*definition.tiers, {"provider": jev["provider"], "model": jev["selector"]}],
    )
    backup_calls = 0

    def back_up(request):
        nonlocal backup_calls
        assert str(request.url) == jev["endpoint"]
        assert all(stream.closed for stream in streams)
        backup_calls += 1
        return httpx.Response(200, json={**SAGEMAKER["reply"], "model": jev["reportedModel"]})

    async with httpx.AsyncClient(transport=httpx.MockTransport(back_up)) as http:
        for route in SAGEMAKER["routingCases"]:
            primary = route["primary"]
            scenario = (
                {"id": primary}
                if primary == "read-timeout"
                else next(case for case in SAGEMAKER["cases"] if case["id"] == primary)
            )
            before = len(calls)
            streams_before = len(streams)
            backup_calls = 0
            routed = u.UrimClient(
                **{
                    **options,
                    "adapters": [adapter, http_adapter(DESCRIPTORS[jev["provider"]])],
                    "routing": u.RoutingPolicy((target, backup), on=(route["on"],)),
                    "env": {jev["credentialEnv"]: "mock-jev"},
                    "http": http,
                }
            )
            result = await routed.decide(fallback_definition, state)
            attempts = [attempt.outcome for attempt in result.attempts]
            assert len(streams) - streams_before == int(primary != "container-unavailable")
            assert all(stream.closed for stream in streams[streams_before:])
            assert attempts == route["attempts"], (route["id"], attempts, result.error)
            assert len(calls) - before == 1
            assert backup_calls == len(route["attempts"]) - 1
            assert result.attempts[0].error.request_id == "fixture-invoke-id"
            assert "synthetic-sensitive-sdk-detail" not in json.dumps(to_json(result))
            if route["attempts"][0] == "timeout":
                assert result.attempts[0].timing.timeout_scope == "transport"
            if backup_calls == 1:
                assert result.ok
                assert result.envelope.fallback.reason == route["on"]
            else:
                assert result.error.type == route["attempts"][0]
            observations.append(
                {
                    "id": "sagemaker/" + route["id"],
                    "calls": 1 + backup_calls,
                    "attempts": attempts,
                    "projection": projected(result),
                }
            )


async def gemini_controls():
    fixture, jev = GEMINI, PROVIDER_CONTROLS["systemone"]
    target = control_target(
        "systemone",
        {
            "provider": "google",
            "selector": fixture["model"],
            "endpoint": fixture["endpoint"],
            "source": fixture["source"],
        },
        3,
        3,
        max_questions=3,
    )
    target = replace(
        target,
        api_version=fixture["apiVersion"],
        capability=replace(target.capability, api_version=fixture["apiVersion"]),
    )
    backup = control_target("systemone", jev, 3, 3, max_questions=3)
    google = adapters.gemini_decisions(input_mode="json-text")
    adapter_list = [google, http_adapter(DESCRIPTORS[jev["provider"]])]
    blocks = (
        [
            {
                "id": "http-block/" + code,
                "kind": "http-error",
                "status": 400,
                "code": code,
                "attempts": ["refused"],
            }
            for code in fixture["httpBlockCodes"]
        ]
        + [
            {
                "id": "feedback-block/" + code,
                "kind": "feedback-block",
                "code": code,
                "attempts": ["refused"],
            }
            for code in fixture["feedbackReasons"]
        ]
        + [
            {
                "id": "conflicting-feedback",
                "kind": "feedback-block",
                "code": "safety",
                "conflict": True,
                "attempts": ["refused"],
            },
            {
                "id": "unknown-feedback",
                "kind": "feedback-block",
                "code": "private-provider-detail",
                "attempts": ["refused"],
            },
        ]
    )
    scenarios = [{**case, "acceptance": "strict"} for case in fixture["cases"]] + [
        {
            **case,
            "id": mode + "/" + case["id"],
            "acceptance": mode,
        }
        for case in blocks
        for mode in ("strict", "partial")
    ]
    input_schema = u.json_schema_adapter({"type": "object"}, lambda value: [])
    tiers = [{"provider": "google", "model": fixture["model"]}, {"provider": jev["provider"], "model": jev["selector"]}]
    forbidden_detail = "synthetic-sensitive-provider-text"

    for case in scenarios:
        questions = deepcopy(fixture["questions"])
        if case.get("reorder"):
            questions[1]["options"].reverse()
        definition = u.define_decision(
            contract="review.triage",
            input=input_schema,
            tiers=tiers,
            questions=[question_from_json(question) for question in questions],
        )
        sends = []
        kind = case["kind"]

        def handle(request):
            if str(request.url) == jev["endpoint"]:
                sends.append("backup")
                return httpx.Response(
                    200,
                    json={
                        "model": jev["reportedModel"],
                        "usage": {"input_tokens": 42, "output_tokens": 0},
                        "answers": fixture["nativeAnswers"],
                    },
                )
            sends.append("google")
            assert str(request.url) == fixture["endpoint"]
            assert request.headers["x-goog-api-key"] == case.get("credential", "google-key")
            wire = json.loads(request.content)
            assert wire == {
                "model": fixture["model"],
                "input": fixture["inputText"],
                "questions": fixture["wireQuestions"],
            }
            assert list(wire["questions"]["team"]["criteria"]) == [o["id"] for o in questions[1]["options"]]
            if kind == "timeout":
                raise httpx.ReadTimeout(forbidden_detail, request=request)
            if kind in ("empty", "invalid"):
                payload = b"" if kind == "empty" else b'{"answers":'
                return httpx.Response(200, content=payload, headers={"content-type": "application/json"})
            if kind == "http-error":
                return httpx.Response(
                    case["status"], json={"error": {"code": case.get("code"), "message": forbidden_detail}}
                )
            if kind == "feedback-block":
                feedback = {"block_reason": case["code"]}
                if case.get("conflict"):
                    feedback["block_reason_message"] = forbidden_detail
                return httpx.Response(
                    200,
                    json={
                        "answers": fixture["nativeAnswers"] if case.get("conflict") else {},
                        "prompt_feedback": feedback,
                    },
                )
            body = {"answers": deepcopy(fixture["nativeAnswers"])}
            if not case.get("noUsage"):
                body["usage"] = {"total_input_tokens": "invalid"} if case.get("badUsage") else fixture["usage"]
            if case.get("reportedModel"):
                body["model"] = case["reportedModel"]
            if kind == "absent":
                del body["answers"]
            if kind == "null":
                body["answers"] = None
            if kind == "empty-map":
                body["answers"] = {}
            if kind == "array":
                body["answers"] = []
            if kind == "missing-answer":
                del body["answers"]["flag"]
            if kind == "extra-answer":
                body["answers"]["extra"] = body["answers"]["flag"]
            if kind == "fake-refusal":
                body["answers"]["flag"] = {"type": "refusal"}
            if kind == "feedback-text":
                body["answers"] = {}
                body["prompt_feedback"] = {"block_reason_message": forbidden_detail}
            if case.get("near"):
                body["answers"]["team"] = {
                    "type": "choice",
                    "choice": "équipe",
                    "probabilities": {
                        "aide": 0.4499,
                        "équipe": 0.4501,
                        "z-route": 0.1,
                    },
                    "confidence": 0.4501,
                }
            return httpx.Response(200, json=body)

        async with httpx.AsyncClient(transport=httpx.MockTransport(handle)) as http:
            client = u.UrimClient(
                adapters=adapter_list,
                routing=u.RoutingPolicy(
                    (target, backup),
                    acceptance=case["acceptance"],
                    capture_raw=case["id"] == "valid-tie",
                    on=("provider_unavailable", "nonconformant_response", "acceptance_failed"),
                ),
                env={
                    "GOOGLE_API_KEY": "" if case.get("clearPrimary") else "google-key",
                    "GEMINI_API_KEY": "gemini-key",
                    jev["credentialEnv"]: "mock-jev",
                },
                credentials={"google": case["override"]} if "override" in case else None,
                http=http,
            )
            result = await client.decide(definition, fixture["state"])
        assert [a.outcome for a in result.attempts] == case["attempts"], (case["id"], result.error)
        expected_sends = (
            [] if case.get("zeroSends") else ["google", "backup"] if len(case["attempts"]) == 2 else ["google"]
        )
        assert sends == expected_sends, case["id"]
        assert forbidden_detail not in json.dumps(to_json(result)), case["id"]
        error = result.error.type if result.error else None
        assert error == (None if case["attempts"][-1] == "ok" else case["attempts"][0]), case["id"]
        projection = projected(result)
        if result.ok and len(sends) == 1:
            assert projection["modelIdentity"] == {
                "requested": fixture["model"],
                "returned": case.get("reportedModel"),
                "resolved": None,
            }
            assert projection["usage"] == {
                "inputTokens": None if case.get("noUsage") else 42,
                "outputTokens": None if case.get("noUsage") else 0,
            }
            flag, team, level = (o["answer"] for o in projection["outcomes"])
            assert flag["nativeValue"] == 0 and flag["selectedOptionId"] == "no"
            assert [p["optionId"] for p in team["distribution"]] == [o["id"] for o in questions[1]["options"]]
            assert team["selectedOptionId"] == ("équipe" if case.get("near") else fixture["effectiveChoiceOrder"][0])
            assert level["nativeValue"] == 1.1 and level["selectedOptionId"] == "high"
            if case["id"] == "valid-tie":
                assert to_json(result.envelope)["raw"] == {
                    "answers": fixture["nativeAnswers"],
                    "usage": fixture["usage"],
                }
        if error == "refused":
            assert result.envelope is None and "projection" not in to_json(result.attempts[0])
            assert "private-provider-detail" not in result.error.message
            assert result.error.status == case.get("status", 200)
        observations.append(
            {
                "id": "gemini/" + case["id"],
                "sends": sends,
                "projection": projection,
                "error": error,
            }
        )

    wrong = deepcopy(fixture["questions"])
    wrong[0]["id"] = "invalid id"
    invalid = u.define_decision(
        contract="review.triage",
        input=input_schema,
        tiers=tiers,
        questions=[question_from_json(q) for q in wrong],
    )
    sends = []

    def unexpected(request):
        sends.append(str(request.url))
        raise AssertionError("unexpected dispatch")

    async with httpx.AsyncClient(transport=httpx.MockTransport(unexpected)) as http:
        client = u.UrimClient(
            adapters=adapter_list,
            routing=u.RoutingPolicy((target, backup)),
            env={"GOOGLE_API_KEY": "google-key"},
            http=http,
        )
        assert (await client.decide(invalid, fixture["state"])).error.type == "invalid_definition"
        assert not sends
        observations.append(
            {
                "id": "gemini/invalid-question-id",
                "sends": [],
                "error": "invalid_definition",
            }
        )
        wrong_endpoint = "https://example.invalid/v1beta/decisions"
        scoped = replace(
            target, endpoint=wrong_endpoint, capability=replace(target.capability, endpoint=wrong_endpoint)
        )
        misplaced = u.UrimClient(
            adapters=adapter_list,
            routing=u.RoutingPolicy((scoped, backup)),
            env={"GOOGLE_API_KEY": "google-key"},
            http=http,
        )
        valid = u.define_decision(
            contract="review.triage",
            input=input_schema,
            tiers=tiers,
            questions=[question_from_json(q) for q in fixture["questions"]],
        )
        assert (await misplaced.decide(valid, fixture["state"])).error.type == "invalid_definition"
        assert not sends
        observations.append(
            {
                "id": "gemini/alternate-endpoint",
                "sends": [],
                "error": "invalid_definition",
            }
        )


async def cloudflare_controls():
    fixture, jev = CLEF, PROVIDER_CONTROLS["systemone"]
    adapter = adapters.cloudflare_clef(account_id=fixture["accountId"])
    assert adapter.endpoint == fixture["endpoint"]
    for account in ("../other", fixture["accountId"] + "\n", fixture["accountId"][1:] + "\n"):
        try:
            adapters.cloudflare_clef(account_id=account)
        except u.UrimError as error:
            assert error.type == "invalid_definition"
        else:
            raise AssertionError("invalid account ID")
    backup = control_target("systemone", jev, 3, 3, max_questions=3)
    input_schema = u.json_schema_adapter({"type": "object"}, lambda value: [])
    forbidden = "synthetic-provider-secret"
    for case in fixture["cases"]:
        model = case.get("model", fixture["model"])
        endpoint = fixture["endpoint"].replace(*case["replace"], 1) if "replace" in case else fixture["endpoint"]
        target = control_target(
            "systemone",
            {
                "provider": "cloudflare",
                "selector": model,
                "endpoint": endpoint,
                "source": fixture["source"],
            },
            3,
            3,
            max_questions=3,
        )
        version = case.get("version", fixture["apiVersion"])
        features = {"x-candidate-feature": "enabled"} if case.get("feature") else {}
        target = replace(
            target,
            api_version=version,
            feature_headers=features,
            capability=replace(target.capability, api_version=version, feature_headers=features),
        )
        questions = deepcopy(fixture["questions"])
        if "questionId" in case:
            questions[0]["id"] = case["questionId"]
        definition = u.define_decision(
            contract="support.triage",
            input=input_schema,
            questions=[question_from_json(q) for q in questions],
            tiers=[{"provider": "cloudflare", "model": model}, {"provider": jev["provider"], "model": jev["selector"]}],
        )
        sends = []
        reply = deepcopy(fixture["reply"])
        if "code" in case:
            reply.update(success=False, errors=[{"code": case["code"], "message": forbidden}])
            if not case.get("withResult"):
                reply["result"] = None
        if case.get("conflict"):
            reply["errors"] = [{"code": 3040, "message": forbidden}]
        if case.get("outerMetadata"):
            reply.update(model=reply["result"]["model"], usage=reply["result"]["usage"])
        if "omit" in case:
            del reply["result"][case["omit"]]

        async def patch_wire(compiled, io):
            wire = replace(compiled.wire, body={**compiled.wire.body, **case["wirePatch"]})
            return await adapter.send_compiled(replace(compiled, wire=wire), io)

        scoped = (
            SimpleNamespace(
                provider=adapter.provider,
                credential_env=adapter.credential_env,
                revision=adapter.revision,
                send_compiled=patch_wire,
            )
            if "wirePatch" in case
            else adapter
        )

        def handle(request):
            if str(request.url) == jev["endpoint"]:
                sends.append("backup")
                return httpx.Response(200, json={**fixture["reply"]["result"], "model": jev["reportedModel"]})
            sends.append("cloudflare")
            assert str(request.url) == fixture["endpoint"], case["id"]
            assert request.method == "POST"
            assert request.headers["authorization"] == "Bearer mock-cloudflare"
            assert json.loads(request.content) == fixture["wire"]
            assert b'"criteria":{"10":"Checkout","2":"Billing","1":"General"}' in request.content
            headers = {
                "content-type": case.get("media", "application/json"),
                "cf-ray": "edge-only",
                "x-request-id": "unverified-header",
            }
            if case.get("redirect"):
                headers["location"] = jev["endpoint"]
            content = case.get("raw", json.dumps(reply["result"] if case.get("flat") else reply))
            return httpx.Response(case.get("status", 200), content=content, headers=headers)

        async with httpx.AsyncClient(transport=httpx.MockTransport(handle), follow_redirects=True) as http:
            client = u.UrimClient(
                adapters=[scoped, http_adapter(DESCRIPTORS[jev["provider"]])],
                routing=u.RoutingPolicy(
                    (target, backup), on=("provider_unavailable",), capture_raw=case["id"] == "wrapped-answers"
                ),
                env={"CLOUDFLARE_AUTH_TOKEN": "mock-cloudflare", jev["credentialEnv"]: "mock-jev"},
                http=http,
            )
            result = await client.decide(definition, fixture["state"])
        no_sends = any(key in case for key in ("replace", "model", "version", "feature", "wirePatch", "questionId"))
        attempts = case["attempts"]
        assert sends == ([] if no_sends else ["cloudflare", "backup"] if len(attempts) == 2 else ["cloudflare"]), case[
            "id"
        ]
        error = result.error.type if result.error else None
        assert error == ("invalid_definition" if no_sends else None if attempts[-1] == "ok" else attempts[0]), case[
            "id"
        ]
        if not no_sends:
            assert [a.outcome for a in result.attempts] == attempts, case["id"]
        result_json = json.dumps(to_json(result))
        assert forbidden not in result_json, case["id"]
        projection = projected(result)
        if case["id"] == "wrapped-answers":
            assert projection["modelIdentity"] == {
                "requested": fixture["model"],
                "returned": "clef-flash",
                "resolved": None,
            }
            assert projection["usage"] == {"inputTokens": 42, "outputTokens": 0}
            flag, queue, severity = (row["answer"] for row in projection["outcomes"])
            assert flag["selectedOptionId"] == "yes" and flag["confidence"]["source"] == "urim_derived"
            assert queue["selectedOptionId"] == "10" and queue["confidence"]["nativeValue"] == 0.7
            assert [p["optionId"] for p in queue["distribution"]] == ["10", "2", "1"]
            assert severity["nativeValue"] == 1.7
            assert to_json(result.envelope)["raw"] == reply
            assert "edge-only" not in result_json and "unverified-header" not in result_json
        observations.append(
            {
                "id": "cloudflare/" + case["id"],
                "sends": sends,
                "projection": projection,
                "error": error,
            }
        )


async def microsoft_controls():
    f, jev = FOUNDRY, PROVIDER_CONTROLS["systemone"]
    input_schema = u.json_schema_adapter({"type": "object"}, lambda value: [])
    backup = control_target("systemone", jev, 3, 3, max_questions=3)
    forbidden = "synthetic-sensitive-token-error"
    credentials = ("env-key", "other-key", "env-token", "explicit-token", "token-1", "token-2")

    for invalid in (
        "https://example.invalid",
        f["resourceEndpoint"] + "/api/projects/demo",
        f["resourceEndpoint"] + ":444",
    ):
        try:
            adapters.microsoft_decisions(resource_endpoint=invalid, deployment=f["deployment"])
        except u.UrimError as error:
            assert error.type == "invalid_definition"
        else:
            raise AssertionError("invalid Foundry resource")

    for case in f["cases"]:
        sends = []
        token_calls = 0

        async def get_token(scope, cancel):
            nonlocal token_calls
            token_calls += 1
            assert scope == "https://cognitiveservices.azure.com/.default"
            assert not cancel.is_set()
            if case.get("throw"):
                raise RuntimeError(forbidden)
            return "" if case.get("emptyToken") else f"token-{token_calls}"

        resource = case.get("resource", f["resourceEndpoint"])
        adapter = adapters.microsoft_decisions(
            resource_endpoint=resource + "/",
            deployment=f["deployment"],
            auth=case.get("auth", "api-key"),
            get_token=get_token if case.get("refresh") else None,
        )
        assert adapter.endpoint == resource + "/providers/microsoft/v1/systemone"
        model, endpoint = case.get("model", f["deployment"]), case.get("targetEndpoint", adapter.endpoint)
        target = control_target(
            "systemone",
            {
                "provider": "microsoft",
                "selector": model,
                "endpoint": endpoint,
                "source": f["source"],
            },
            3,
            3,
            max_questions=3,
        )
        version = case.get("version", f["apiVersion"])
        target = replace(target, api_version=version, capability=replace(target.capability, api_version=version))
        questions = deepcopy(f["questions"])
        if case.get("imageQuestion"):
            questions[1]["options"][0]["description"] = "Inspect image:photo.png"
        if case.get("imageInstructions"):
            questions[0]["instructions"] = "Inspect image:photo.png"
        if "imageBinaryCriterion" in case:
            questions[0]["criteria"][case["imageBinaryCriterion"]] = "Inspect image:photo.png"
        if case.get("imageOrdinal"):
            questions[2]["levels"][1]["description"] = "Visible damage in [photo]"
        definition = u.define_decision(
            contract="support.triage",
            input=input_schema,
            questions=[question_from_json(q) for q in questions],
            tiers=[{"provider": "microsoft", "model": model}, {"provider": jev["provider"], "model": jev["selector"]}],
        )
        state = f["state"]
        if case.get("badInput"):
            state = ""
        if case.get("imageState"):
            state = {"report": "Inspect image:photo.png"}
        if case.get("bracketImageState"):
            state = {"report": [{"attachment": "[photo]"}]}
        reply = deepcopy(f["reply"])
        if "omit" in case:
            del reply[case["omit"]]
        if case.get("badUsage"):
            reply["usage"]["input_tokens"] = "bad"
        if "returned" in case:
            reply["model"] = case["returned"]
        if "legend" in case:
            reply["answers"]["severity"]["legend"] = case["legend"]
        if case.get("fakeRefusal"):
            reply["answers"]["repeat"] = {"type": "refusal", "reason": forbidden}

        def handle(request):
            if str(request.url) == jev["endpoint"]:
                sends.append("backup")
                body = deepcopy(f["reply"])
                body["model"] = jev["reportedModel"]
                body["answers"]["severity"]["legend"] = {
                    "0": "Minor",
                    "1": "Major",
                    "2": "Critical",
                }
                return httpx.Response(200, json=body)
            sends.append("microsoft")
            if case.get("sends") == 0:
                return httpx.Response(200, json=reply)
            assert str(request.url) == adapter.endpoint, case["id"]
            assert request.method == "POST"
            name, auth = case.get("headers", ("api-key", "env-key"))
            assert request.headers[name] == (f"{auth}{token_calls}" if "repeat" in case else auth)
            assert ("api-key" if name == "authorization" else "authorization") not in request.headers
            assert json.loads(request.content) == f["wire"]
            assert b'"criteria":{"10":"Checkout","2":"Billing","1":"Accounts"}' in request.content
            headers = {"apim-request-id": "mock-foundry-request"}
            if case.get("status") == 302:
                headers["location"] = "https://example.invalid"
            return httpx.Response(
                case.get("status", 200),
                headers=headers,
                json={"error": {"message": forbidden}} if "status" in case else reply,
            )

        async with httpx.AsyncClient(transport=httpx.MockTransport(handle), follow_redirects=True) as http:
            client = u.UrimClient(
                adapters=[adapter, http_adapter(DESCRIPTORS[jev["provider"]])],
                routing=u.RoutingPolicy(
                    (target, backup), on=("provider_unavailable",), capture_raw=case["id"] == "score-legend"
                ),
                env={
                    "AZURE_API_KEY": "env-key",
                    "AZURE_ENTRA_TOKEN": "env-token",
                    jev["credentialEnv"]: "mock-jev",
                },
                credentials={"microsoft": case["override"]} if "override" in case else None,
                http=http,
            )
            for call in range(case.get("repeat", 1)):
                result = await client.decide(definition, state)
                error = result.error.type if result.error else None
                projection = projected(result)
                attempts = case.get("attempts")
                if attempts:
                    assert [a.outcome for a in result.attempts] == attempts, case["id"]
                expected_error = case["error"] if "error" in case else None if attempts[-1] == "ok" else attempts[0]
                expected_sends = (
                    []
                    if case.get("sends") == 0
                    else ["microsoft", "backup"]
                    if len(attempts) == 2
                    else ["microsoft"] * (call + 1)
                )
                assert sends == expected_sends, (case["id"], sends)
                assert error == expected_error, case["id"]
                result_json = json.dumps(to_json(result))
                assert all(value not in result_json for value in (forbidden, f["state"]["subject"], *credentials)), (
                    case["id"]
                )
                if result.ok and len(attempts) == 1:
                    assert projection["modelIdentity"] == {
                        "requested": f["deployment"],
                        "returned": reply.get("model"),
                        "resolved": None,
                    }
                    assert projection["usage"] == {
                        "inputTokens": reply.get("usage", {}).get("input_tokens"),
                        "outputTokens": reply.get("usage", {}).get("output_tokens"),
                    }
                    repeat, queue, severity = (row["answer"] for row in projection["outcomes"])
                    assert repeat["nativeValue"] == 0 and repeat["selectedOptionId"] == "no"
                    assert queue["selectedOptionId"] == "10" and queue["confidence"]["nativeValue"] == 0.74
                    assert [row["optionId"] for row in queue["distribution"]] == ["10", "2", "1"]
                    assert severity["nativeValue"] == 1.65 and severity["selectedOptionId"] == "high"
                    assert severity["confidence"]["nativeValue"] == 0.61
                    assert "mock-foundry-request" in result_json
                    envelope = to_json(result.envelope)
                    if case["id"] == "score-legend":
                        assert envelope["raw"] == reply
                    else:
                        assert "raw" not in envelope
                observations.append(
                    {
                        "id": "microsoft/" + case["id"] + "/" + str(call),
                        "sends": list(sends),
                        "projection": projection,
                        "error": error,
                    }
                )
        expected_token_calls = case.get("repeat", 1) if case.get("refresh") and "override" not in case else 0
        assert token_calls == expected_token_calls, case["id"]


async def main():
    await corpus()
    await choice_order()
    await wire_cases()
    await chains()
    await compatibility()
    await validation_origins()
    await repeated_decisions(False)
    await repeated_decisions(True)
    await built_in_controls()
    await liquid_controls()
    await perplexity_controls()
    await sagemaker_controls()
    await gemini_controls()
    await cloudflare_controls()
    await microsoft_controls()
    if os.environ.get("URIM_CONFORMANCE_IDENTITIES"):
        Path(os.environ["URIM_CONFORMANCE_IDENTITIES"]).write_text(json.dumps(sdk_identities))
    if os.environ.get("URIM_CONFORMANCE_OUTPUT"):
        Path(os.environ["URIM_CONFORMANCE_OUTPUT"]).write_text(json.dumps(observations))
    print(f"POC Python conformance: {len(observations)} independently specified HTTP cases passed")


if __name__ == "__main__":
    asyncio.run(main())
