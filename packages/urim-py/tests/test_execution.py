import asyncio
import json
from collections.abc import Mapping
from contextlib import AsyncExitStack
from dataclasses import replace
from functools import wraps
from pathlib import Path

import httpx
import pytest
from conftest import JEV, OPENAI
from fake_systemone import FAKE_ENV, FAKE_SYSTEMONE

import urim
from urim import BinaryQuestion, ChoiceQuestion, QuestionOption
from urim.adapters import http_adapter, openai_decisions
from urim.boundary import parse_price_table, to_json
from urim.decision_types import AnsweredQuestion, CapabilityProfile, ChoiceAnswer, DecisionConfidence
from urim.errors import UrimError
from urim.types import WireReply


def run(fn):
    @wraps(fn)
    def wrapped(*args, **kwargs):
        return asyncio.run(fn(*args, **kwargs))

    return wrapped


def profile(t):
    return CapabilityProfile(
        "synthetic",
        "1",
        "urim/poc-1",
        "urim/request-1",
        t.provider,
        t.camp,
        "jev-1.14.0" if t.model == "jev" else t.model,
        f"https://example.invalid/v1/{t.camp}",
        None,
        {},
        "supported",
        ("binary", "choice", "ordinal"),
        10,
        10,
        10,
        ("https://example.invalid/synthetic",),
    )


def setup():
    d = urim.define_resolved_decision(
        contract="quality@1.0.0",
        tiers=[JEV, OPENAI],
        input=urim.json_schema_adapter({"type": "object"}, lambda v: []),
        questions=[
            BinaryQuestion(
                id="flag",
                instructions="Flag?",
                criteria=None,
            )
        ],
    )
    p = urim.RoutingPolicy(
        tuple(
            urim.RoutingTarget(
                t.id,
                profile(t),
                endpoint=profile(t).endpoint,
                quality=(urim.MetricCutoff("flag", "binary_margin_v1", 0.7),),
            )
            for t in d.tiers
        ),
        on=("acceptance_failed",),
    )

    class Adapter:
        provider = "*"
        credential_env = None

        def __init__(self):
            self.calls = []

        async def send_compiled(self, c, io):
            self.calls.append(c)
            p = 0.6 if len(self.calls) == 1 else 0.9
            a = (
                {"type": "noul", "noul": p}
                if c.request.family == "systemone"
                else {"type": "predicate", "probability": p}
            )
            return WireReply(
                200,
                {},
                {
                    "model": c.request.model,
                    "usage": {"input_tokens": 1, "output_tokens": 1},
                    "answers": {"flag": a} if c.request.family == "systemone" else [{"name": "flag", **a}],
                },
                0,
            )

    return d, p, Adapter()


def test_export():
    assert callable(getattr(urim, "create_policy_client", None))


@run
async def test_quality_progress():
    d, p, a = setup()
    r = await urim.create_policy_client(adapters=[a]).decide(d, {}, p)
    assert r.ok and len(a.calls) == 2
    assert [a.outcome for a in r.attempts] == ["acceptance_failed", "ok"]
    assert r.attempts[0].projection.outcomes[0].status == "abstained"
    assert r.attempts[0].assessments[0].value == 0.2
    assert r.envelope.fallback.reason == "acceptance_failed"
    assert urim.read_decision_envelope(to_json(r.envelope))[0]


def client(a, **kwargs):
    return urim.create_policy_client(adapters=[a], **kwargs)


@pytest.mark.parametrize("cutoff", [None, 0, 0.2])
@run
async def test_cutoff_boundary(cutoff):
    d, p, a = setup()
    p = replace(p, targets=tuple(replace(t, quality=(replace(t.quality[0], cutoff=cutoff),)) for t in p.targets))
    assert (await client(a).decide(d, {}, p)).ok
    assert len(a.calls) == 1


@pytest.mark.parametrize(
    "patch",
    [
        {"metric": "native_confidence"},
        {"metric": "calibrated"},
        {"cutoff": -0.1},
        {"cutoff": 1.1},
        {"cutoff": float("nan")},
        {"cutoff": True},
        {"question_id": "absent"},
    ],
)
@run
async def test_invalid_rules(patch):
    d, p, a = setup()
    p = replace(p, targets=(replace(p.targets[0], quality=(replace(p.targets[0].quality[0], **patch),)), p.targets[1]))
    r = await client(a).decide(d, {}, p)
    assert r.error.type == "invalid_definition" and not a.calls


@run
async def test_exhausted_and_no_quality_policy():
    d, p, a = setup()
    r = await client(a).decide(d, {}, replace(p, on=()))
    assert r.error.type == "acceptance_failed" and r.envelope is not None and len(a.calls) == 1
    d, p, a = setup()
    p = replace(p, targets=tuple(replace(t, quality=(replace(t.quality[0], cutoff=1),)) for t in p.targets))
    r = await client(a).decide(d, {}, p)
    assert r.error.type == "acceptance_failed" and len(a.calls) == 2 and r.envelope is not None
    assert urim.read_decision_envelope(to_json(r.envelope))[0]


def test_missing_metric():
    os = (
        AnsweredQuestion(
            "c", "answered", ChoiceAnswer("choice", "a", "a", DecisionConfidence(None, None, None, 0), None)
        ),
    )
    ids, checks = urim.evaluate_quality(os, (urim.MetricCutoff("c", "native_confidence", 0),))
    assert ids == ("c",) and checks[0].value is None
    ids, checks = urim.evaluate_quality(os, (urim.MetricCutoff("c", "native_confidence", None),))
    assert not ids and checks[0].passes


@pytest.mark.parametrize("mode", ["strict", "partial"])
@run
async def test_mixed_refusal(mode):
    d, p, a = setup()
    d = replace(d, tiers=(OPENAI, JEV), questions=(*d.questions, replace(d.questions[0], id="sibling")))
    p = replace(
        p,
        acceptance=mode,
        on=(),
        targets=tuple(replace(t, quality=()) for t in p.targets),
    )

    async def send(c, io):
        a.calls.append(c)
        return WireReply(
            200,
            {},
            {
                "model": c.request.model,
                "usage": {"input_tokens": 1, "output_tokens": 0},
                "answers": [
                    {
                        "name": "flag",
                        "type": "predicate",
                        "probability": 0.9,
                    },
                    {"name": "sibling", "type": "refusal"},
                ],
            },
            0,
        )

    a.send_compiled = send
    r = await client(a).decide(d, {}, p)
    assert r.ok == (mode == "partial") and len(a.calls) == 1
    assert [o.status for o in r.envelope.outcomes] == ["answered", "refused"]


@run
async def test_unsupported():
    d, p, a = setup()
    p = replace(
        p,
        skip_unsupported=True,
        targets=(
            replace(p.targets[0], capability=replace(p.targets[0].capability, support="unsupported")),
            p.targets[1],
        ),
    )
    send = a.send_compiled

    async def call(c, io):
        a.calls.append(None)
        return await send(c, io)

    a.send_compiled = call
    r = await client(a).decide(d, {}, p)
    assert r.ok and [a.outcome for a in r.attempts] == ["skipped_unsupported", "ok"]
    assert r.envelope.fallback.reason == "unsupported"
    assert urim.read_decision_envelope(to_json(r.envelope))[0]


@run
async def test_once_and_snapshot():
    d, p, a = setup()
    state = {"text": "before"}
    counts = []

    def prepare(value):
        counts.append("prepare")
        return value

    d = replace(d, prepare=prepare)
    send = a.send_compiled

    async def call(c, io):
        state["text"] = "after"
        return await send(c, io)

    a.send_compiled = call
    r = await client(a).decide(d, state, p)
    assert r.ok and counts == ["prepare"] and a.calls[1].request.state["text"] == "before"


@run
async def test_inputs_and_targets():
    d, p, a = setup()

    def bad(value):
        raise RuntimeError("private sentinel")

    r = await client(a).decide(replace(d, prepare=bad), {}, p)
    assert r.error.type == "invalid_input" and not a.calls and "private sentinel" not in str(to_json(r))
    for targets in [(), (p.targets[0], p.targets[0])]:
        assert (await client(a).decide(d, {}, replace(p, targets=targets))).error.type == "invalid_definition"


@pytest.mark.parametrize("kind", ["provider_unavailable", "internal"])
@run
async def test_technical_stop(kind):
    d, p, a = setup()
    p = replace(p, on=("provider_unavailable",))
    send = a.send_compiled
    first = True

    async def call(c, io):
        nonlocal first
        if first:
            first = False
            a.calls.append(None)
            raise UrimError(kind, "synthetic")
        return await send(c, io)

    a.send_compiled = call
    r = await client(a).decide(d, {}, p)
    assert r.ok == (kind == "provider_unavailable")
    if not r.ok:
        assert r.error.type == "internal"


@run
async def test_cancel_and_total_deadline():
    d, p, a = setup()
    event = asyncio.Event()
    event.set()
    assert (await client(a).decide(d, {}, p, cancel=event)).error.type == "cancelled" and not a.calls

    async def hang(c, io):
        a.calls.append(c)
        await asyncio.Event().wait()

    a.send_compiled = hang
    r = await client(a, now=lambda: 0).decide(d, {}, replace(p, on=("timeout",)), deadline_ms=5)
    assert r.error.type == "all_tiers_failed" and len(a.calls) == 1
    assert [a.outcome for a in r.attempts] == ["timeout", "timeout"]


@run
async def test_task_cancel():
    d, p, a = setup()
    entered = asyncio.Event()

    async def hang(c, io):
        a.calls.append(c)
        entered.set()
        await asyncio.Event().wait()

    a.send_compiled = hang
    t = asyncio.create_task(client(a).decide(d, {}, p))
    await entered.wait()
    t.cancel()
    with pytest.raises(asyncio.CancelledError):
        await t
    assert len(a.calls) == 1


@run
async def test_prod_and_legacy():
    d, p, a = setup()
    with pytest.raises(UrimError) as e:
        client(a, mode="prod")
    assert e.value.type == "lock_violation" and not a.calls

    class Legacy:
        provider = "*"
        credential_env = None

        async def send(self, req, io):
            raise AssertionError("must not send")

    assert (await client(Legacy()).decide(d, {}, p)).error.type == "invalid_definition"


@run
async def test_reader():
    d, p, a = setup()
    r = await client(a).decide(d, {}, p)
    assert r.ok
    for key, value in [("value", 0.9), ("passes", True), ("reason", "passed")]:
        v = to_json(r.envelope)
        v["attempts"][0]["assessments"][0][key] = value
        assert not urim.read_decision_envelope(v)[0]
    v = to_json(r.envelope)
    del v["attempts"][0]["projection"]
    assert not urim.read_decision_envelope(v)[0]


@run
async def test_interpret_outside_fallback():
    d, p, a = setup()
    p = replace(p, targets=tuple(replace(t, quality=()) for t in p.targets))
    with pytest.raises(RuntimeError, match="consumer defect"):
        r = await client(a).decide(d, {}, p)
        assert r.ok
        raise RuntimeError("consumer defect")
    assert len(a.calls) == 1


@run
async def test_real_adapter_compiled_headers_and_fault_fallback():
    import httpx
    from fake_systemone import FAKE_ENV, FAKE_SYSTEMONE

    from urim.adapters import http_adapter, openai_decisions

    t = JEV
    d, p, _ = setup()
    d = replace(d, tiers=(t, OPENAI))
    targets = []
    for tier in d.tiers:
        cap = replace(profile(tier), api_version="synthetic-preview", feature_headers={"x-feature-mode": "synthetic"})
        targets.append(
            urim.RoutingTarget(
                tier.id,
                cap,
                endpoint=cap.endpoint,
                api_version=cap.api_version,
                feature_headers=cap.feature_headers,
            )
        )
    p = urim.RoutingPolicy(tuple(targets), on=("provider_unavailable",))
    requests = []

    async def handler(req):
        import json

        requests.append(req)
        assert req.headers["x-feature-mode"] == "synthetic"
        assert req.headers["authorization"] == "Bearer synthetic-key"
        body = json.loads(req.content)
        if len(requests) == 1:
            assert body["questions"]["flag"] == {"type": "noul", "instructions": "Flag?"}
            raise httpx.ConnectError("synthetic socket")
        assert body["input"] == [
            {
                "type": "message",
                "role": "user",
                "content": [{"type": "input_json", "data": {"text": "prepared"}}],
            }
        ]
        assert body["questions"] == [
            {
                "name": "flag",
                "type": "predicate",
                "instructions": "Flag?",
            }
        ]
        return httpx.Response(
            200,
            headers={"x-request-id": "synthetic-rid"},
            json={
                "model": "returned-model",
                "usage": {"input_tokens": 2, "output_tokens": 0},
                "answers": [
                    {
                        "name": "flag",
                        "type": "predicate",
                        "probability": 0.95,
                    }
                ],
            },
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler), follow_redirects=True) as http:
        r = await urim.create_policy_client(
            adapters=[http_adapter(FAKE_SYSTEMONE), openai_decisions()],
            env={FAKE_ENV: "synthetic-key", "OPENAI_API_KEY": "synthetic-key"},
            http=http,
        ).decide(d, {"text": "prepared"}, p)
    assert r.ok and len(requests) == 2
    assert str(requests[1].url) == targets[1].endpoint
    assert r.envelope.request_ids[OPENAI.id] == "synthetic-rid"
    assert r.envelope.model_identity.returned == "returned-model"


@run
async def test_redirect_disabled_on_shared_http():
    import httpx

    from urim.adapters import openai_decisions

    d, p, _ = setup()
    d = replace(d, tiers=(OPENAI,))
    p = urim.RoutingPolicy((urim.RoutingTarget(OPENAI.id, profile(OPENAI), endpoint=profile(OPENAI).endpoint),))
    calls = []

    async def handler(req):
        calls.append(req)
        return httpx.Response(307, headers={"location": "https://other.invalid"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler), follow_redirects=True) as http:
        r = await urim.create_policy_client(
            adapters=[openai_decisions()],
            env={"OPENAI_API_KEY": "synthetic-key"},
            http=http,
        ).decide(d, {}, p)
    assert not r.ok and len(calls) == 1


@run
async def test_choice_native_confidence():
    d, p, a = setup()
    d = replace(
        d,
        questions=(
            ChoiceQuestion(
                id="c",
                instructions="Choose",
                options=(QuestionOption("a", "A"), QuestionOption("b", "B")),
            ),
        ),
    )
    p = replace(
        p, targets=tuple(replace(t, quality=(urim.MetricCutoff("c", "native_confidence", 0.7),)) for t in p.targets)
    )

    async def send(c, io):
        a.calls.append(c)
        confidence = 0.6 if len(a.calls) == 1 else 0.8
        answer = {
            "type": "choice",
            "choice": "a",
            "confidence": confidence,
            "probabilities": {"a": 0.9, "b": 0.1}
            if c.request.family == "systemone"
            else [{"value": "a", "probability": 0.9}, {"value": "b", "probability": 0.1}],
        }
        return WireReply(
            200,
            {},
            {
                "model": c.request.model,
                "usage": {"input_tokens": 1, "output_tokens": 0},
                "answers": {"c": answer} if c.request.family == "systemone" else [{"name": "c", **answer}],
            },
            0,
        )

    a.send_compiled = send
    r = await client(a).decide(d, {}, p)
    assert r.ok and len(a.calls) == 2 and r.attempts[0].assessments[0].value == 0.6


@run
async def test_hooks_and_flush():
    d, p, a = setup()
    records = []
    errors = []

    async def hook(record):
        records.append(record)
        raise RuntimeError("hook defect")

    c = client(a, on_settled=hook, on_hook_error=lambda e, r: errors.append(e))
    assert (await c.decide(d, {}, p)).ok
    await c.flush()
    assert len(records) == len(errors) == 1 and records[0].settled == "urim/2"


@pytest.mark.parametrize(
    ("scenario", "expected_error", "sends"),
    [
        ("unmatched compact tier", "invalid_definition", 0),
        ("invalid routing context", "invalid_input", 0),
        ("engine failure", "invalid_input", 0),
        ("engine success", None, 1),
    ],
)
@run
async def test_urim_client_settles_once_after_each_result(scenario, expected_error, sends):
    d, policy, adapter = setup()
    tiers = [{"provider": JEV.provider, "model": "unmatched-model"}] if scenario == "unmatched compact tier" else [JEV]
    definition = urim.define_decision(
        contract=d.contract,
        input=d.input,
        questions=d.questions,
        tiers=tiers,
    )
    target = replace(policy.targets[0], quality=())
    records = []
    errors = []
    hook_error = RuntimeError("hook defect")

    async def hook(record):
        await asyncio.sleep(0)
        records.append(record)
        raise hook_error

    client = urim.UrimClient(
        routing=urim.RoutingPolicy((target,)),
        adapters=[adapter],
        on_settled=hook,
        on_hook_error=lambda error, record: errors.append((error, record)),
    )
    options = {}
    if scenario == "invalid routing context":
        options["routing_context"] = {"count": float("inf")}
    if scenario == "engine failure":
        options["deadline_ms"] = 0
    result = await client.decide(definition, {}, **options)
    assert (result.error.type if result.error else None) == expected_error
    assert len(result.attempts) == len(adapter.calls) == sends
    await client.flush()
    await client.flush()
    assert len(records) == 1
    record = records[0]
    assert record.settled == "urim/2"
    assert record.result is result
    assert errors == [(hook_error, record)]


async def _credential_client(stack, entry, expected, *, fallback=False, **options):
    d, policy, _ = setup()
    tiers = d.tiers if fallback else d.tiers[:1]
    definition = urim.define_resolved_decision(
        contract=d.contract,
        input=d.input,
        tiers=tiers,
        questions=d.questions,
    )
    routing = urim.RoutingPolicy(
        tuple(replace(t, quality=()) for t in policy.targets[: len(tiers)]),
        on=(urim.FailureReason.PROVIDER_UNAVAILABLE,),
    )
    sends = []

    async def send(request):
        system_one = request.url.path.endswith("/systemone")
        family = "systemone" if system_one else "decisions"
        expected_key = expected[len(sends)] if len(sends) < len(expected) else None
        sends.append(family)
        matches = expected_key is not None and request.headers.get("authorization") == f"Bearer {expected_key}"
        assert matches, "unexpected outbound authorization"
        if fallback and system_one:
            return httpx.Response(529, json={})
        model = json.loads(request.content)["model"]
        answers = (
            {"flag": {"type": "noul", "noul": 0.9}}
            if system_one
            else [
                {
                    "name": "flag",
                    "type": "predicate",
                    "probability": 0.9,
                }
            ]
        )
        return httpx.Response(
            200,
            json={
                "model": model,
                "answers": answers,
                "usage": {"input_tokens": 1, "output_tokens": 0},
            },
        )

    http = await stack.enter_async_context(httpx.AsyncClient(transport=httpx.MockTransport(send)))
    deps = dict(
        adapters=[http_adapter(FAKE_SYSTEMONE), *([openai_decisions()] if fallback else [])],
        hook_ids=urim.HookIds(input="test-input", transport="test-http"),
        http=http,
        **options,
    )
    if entry == "constructor":
        client = urim.UrimClient(routing=routing, **deps)
        return sends, lambda: client.decide(definition, {}), lambda: client.emit(definition)
    client = urim.create_policy_client(**deps)
    return sends, lambda: client.decide(definition, {}, routing), lambda: client.emit(definition, routing)


@pytest.mark.parametrize("entry", ["factory", "constructor"])
@run
async def test_credentials_ambient_rotation(entry, monkeypatch):
    async with AsyncExitStack() as stack:
        monkeypatch.setenv(FAKE_ENV, "mock-key-first")
        first, decide_first, _ = await _credential_client(stack, entry, ["mock-key-first"])
        monkeypatch.setenv(FAKE_ENV, "mock-key-second")
        second, decide_second, _ = await _credential_client(stack, entry, ["mock-key-second"])
        monkeypatch.delenv(FAKE_ENV)
        missing, decide_missing, _ = await _credential_client(stack, entry, [])
        assert not first and not second and not missing
        results = await asyncio.gather(decide_first(), decide_second())
        assert all(r.ok for r in results)
        assert len(first) == len(second) == 1
        assert (await decide_missing()).error.type == "auth"
        assert not missing


@pytest.mark.parametrize("entry", ["factory", "constructor"])
@run
async def test_credentials_explicit_maps(entry, monkeypatch):
    monkeypatch.setenv(FAKE_ENV, "mock-host-only")
    async with AsyncExitStack() as stack:
        env = {FAKE_ENV: "mock-map-first"}
        empty = {}
        first, decide_first, _ = await _credential_client(stack, entry, ["mock-map-first"], env=env)
        missing, decide_missing, _ = await _credential_client(stack, entry, [], env=empty)
        env[FAKE_ENV] = "mock-map-second"
        empty[FAKE_ENV] = "mock-map-later"
        second, decide_second, _ = await _credential_client(stack, entry, ["mock-map-second"], env=env)
        assert not first and not second and not missing
        results = await asyncio.gather(decide_first(), decide_second())
        assert all(r.ok for r in results)
        assert len(first) == len(second) == 1
        assert (await decide_missing()).error.type == "auth"
        assert not missing


@pytest.mark.parametrize("entry", ["factory", "constructor"])
@run
async def test_credentials_overrides_are_per_provider_and_outside_serialization(entry):
    async with AsyncExitStack() as stack:
        env = {FAKE_ENV: "mock-shared-systemone", "OPENAI_API_KEY": "mock-shared-decisions"}
        credentials = {JEV.provider: "mock-provider-override"}
        first, decide_first, _ = await _credential_client(
            stack, entry, ["mock-shared-systemone", "mock-shared-decisions"], env=env, fallback=True
        )
        second, decide_second, emit = await _credential_client(
            stack,
            entry,
            ["mock-provider-override", "mock-shared-decisions"],
            env=env,
            credentials=credentials,
            fallback=True,
        )
        credentials[JEV.provider] = "mock-later-override"
        results = await asyncio.gather(decide_first(), decide_second())
        assert all(r.ok for r in results)
        assert first == second == ["systemone", "decisions"]
        serialized = json.dumps(to_json([results, emit(), urim.create_execution_lock(emit())]))
        for sentinel in (*env.values(), "mock-provider-override", "mock-later-override"):
            present = sentinel in serialized
            assert not present, "credential appeared in serializable SDK data"


@pytest.mark.parametrize("entry", ["factory", "constructor"])
@run
async def test_credentials_reads_only_the_active_adapters_environment_name(entry):
    class ScopedEnvironment(Mapping):
        def __getitem__(self, key):
            assert key == FAKE_ENV
            return "mock-adapter-key"

        def __iter__(self):
            raise AssertionError("unexpected environment enumeration")

        def __len__(self):
            return 1

    async with AsyncExitStack() as stack:
        sends, decide, _ = await _credential_client(stack, entry, ["mock-adapter-key"], env=ScopedEnvironment())
        assert (await decide()).ok and len(sends) == 1


@pytest.mark.parametrize("entry", ["factory", "constructor"])
@run
async def test_credentials_invalid_override_stops_before_http(entry):
    async with AsyncExitStack() as stack:
        for invalid in ("", " ", "mock-invalid\nkey"):
            sends, decide, _ = await _credential_client(
                stack, entry, [], env={FAKE_ENV: "mock-valid-env"}, credentials={JEV.provider: invalid}
            )
            assert (await decide()).error.type == "auth"
            assert not sends


@run
async def test_context_routing_defaults_for_imported_and_inline_targets():
    definition, policy, adapter = setup()
    target = replace(policy.targets[0], quality=())
    definition = replace(definition, tiers=definition.tiers[:1])
    declarative = urim.RoutingPolicy(
        targets=(target,),
        selection=urim.RoutingSelection(
            rules=(),
            otherwise=target.tier_id,
            on_failure=(),
        ),
    )
    inline = to_json(declarative)
    del inline["targets"][0]["featureHeaders"]
    imported = urim.RoutingPolicy.from_json(json.loads(json.dumps(inline)))
    assert imported.targets[0].feature_headers == {}
    hashes = set()
    for routing in (declarative, imported, inline):
        client = urim.UrimClient(
            routing=routing,
            adapters=[adapter],
            hook_ids=urim.HookIds(input="default-input"),
        )
        hashes.add(client.emit(definition).hash)
        assert (await client.decide(definition, {})).ok
    assert len(hashes) == 1 and len(adapter.calls) == 3


@run
async def test_declarative_routing_preserves_uri55_plans_dispatch_and_locks(monkeypatch):
    cases = json.loads((Path(__file__).parents[2] / "conformance/routing-cases.json").read_text())
    economy = urim.tier(
        provider="synthetic-economy",
        model="fixture",
        version="1",
        camp="systemone",
        question_types=["choice"],
    )
    monkeypatch.setitem(urim.DESCRIPTORS, economy.provider, replace(FAKE_SYSTEMONE, provider=economy.provider))
    definition = urim.define_decision(
        contract="support.triage",
        tiers=[JEV, OPENAI, economy],
        input=urim.json_schema_adapter({"type": "object"}, lambda _: []),
        questions=[
            ChoiceQuestion(
                id="team",
                instructions="Choose the support team.",
                options=(
                    QuestionOption("billing", "Payments"),
                    QuestionOption("technical", "Technical issues"),
                    QuestionOption("fraud", "Suspected fraud"),
                ),
            )
        ],
    )

    field = "site.callsPerMinute"
    ticket = {"text": "I was charged twice."}
    tier_ids = {
        "jev": JEV.id,
        "openai": OPENAI.id,
        "economy": economy.id,
    }
    for case in cases:
        ineligible = case.get("ineligible", ())
        second_reply = case.get("secondReply", 200)

        def target(tier, name, ineligible=ineligible):
            capability = profile(tier)
            if name in ineligible:
                capability = replace(capability, support="unknown")
            return urim.RoutingTarget(tier.id, capability, endpoint=capability.endpoint)

        jev, alternate, openai = (target(JEV, "jev"), target(economy, "economy"), target(OPENAI, "openai"))
        skip = "ineligible" in case
        earlier = urim.RoutingRule(
            id="highVolume",
            field=field,
            at_least=500,
            tier_id=economy.id,
        )
        later = urim.RoutingRule(
            id="overlapping",
            field=field,
            at_least=600,
            tier_id=JEV.id,
        )
        declarative = urim.RoutingPolicy(
            targets=(jev, openai, alternate),
            skip_unsupported=skip,
            selection=urim.RoutingSelection(
                rules=(earlier, later),
                otherwise=JEV.id,
                on_failure=(urim.RoutingFallback(reason=urim.FailureReason.PROVIDER_UNAVAILABLE, tier_id=OPENAI.id),),
            ),
        )
        inline = to_json(declarative)
        imported = urim.RoutingPolicy.from_json(json.loads(json.dumps(inline)))
        if case is cases[0]:
            for invalid in (
                {"field": "site..callsPerMinute"},
                {"atLeast": "500"},
                {"tierId": "missing-target"},
                {"field": "site"},
            ):
                rules = [{**to_json(earlier), **invalid}, to_json(later)]
                malformed = {**inline, "selection": {**inline["selection"], "rules": rules}}
                with pytest.raises(urim.UrimError) as error:
                    urim.RoutingPolicy.from_json(malformed)
                assert error.value.type == "invalid_definition"
            selection = inline["selection"]
            duplicate = [*inline["targets"], inline["targets"][0]]
            conflicting = [*inline["targets"], {**inline["targets"][0], "endpoint": "https://other.invalid"}]
            invalid_policies = (
                {**inline, "targets": duplicate},
                {**inline, "targets": conflicting},
                {**inline, "selection": {**selection, "otherwise": "missing-target"}},
                {
                    **inline,
                    "selection": {**selection, "rules": [to_json(earlier), to_json(replace(later, id=earlier.id))]},
                },
                {**inline, "selection": {**selection, "onFailure": [{"reason": "auth", "tierId": OPENAI.id}]}},
                {
                    **inline,
                    "selection": {**selection, "onFailure": [{"reason": "timeout", "tierId": "missing-target"}]},
                },
                {**inline, "selection": {**selection, "onFailure": selection["onFailure"] * 2}},
            )
            for malformed in invalid_policies:
                with pytest.raises(urim.UrimError) as error:
                    urim.RoutingPolicy.from_json(malformed)
                assert error.value.type == urim.ErrorCode.INVALID_DEFINITION.value
        ids = set()
        for routing in (declarative, imported):
            sends = []

            class Adapter:
                provider = "*"
                credential_env = None
                revision = "triage-mock-v1"

                async def send_compiled(
                    self,
                    compiled,
                    io,
                    sends=sends,
                    first_reply=case["firstReply"],
                    second_reply=second_reply,
                ):
                    request = compiled.request
                    assert request.state == ticket
                    assert "callsPerMinute" not in json.dumps(to_json(compiled.wire.body))
                    sends.append(
                        "openai"
                        if request.family == "decisions"
                        else ("economy" if request.model == "fixture" else "jev")
                    )
                    status = first_reply if len(sends) == 1 else second_reply
                    probabilities = {
                        "billing": 0.8,
                        "technical": 0.15,
                        "fraud": 0.05,
                    }
                    base = {
                        "type": "choice",
                        "choice": "billing",
                        "confidence": 0.65,
                    }
                    answers = (
                        {"team": {**base, "probabilities": probabilities}}
                        if request.family == "systemone"
                        else [
                            {
                                **base,
                                "name": "team",
                                "probabilities": [
                                    {"value": value, "probability": score} for value, score in probabilities.items()
                                ],
                            }
                        ]
                    )
                    return WireReply(
                        status,
                        {},
                        {
                            "model": request.model,
                            "answers": answers,
                            "usage": {"input_tokens": 8, "output_tokens": 0},
                        },
                        0,
                    )

            deps = dict(
                routing=routing,
                adapters=[Adapter()],
                now=lambda: 0,
                hook_ids=urim.HookIds(input="triage-input", clock="triage-clock"),
            )
            emitted = urim.UrimClient(**deps).emit(definition)
            lock = urim.create_execution_lock(emitted)
            ids.add(lock.contract.hash)
            client = urim.UrimClient(
                **deps,
                mode="prod",
                registrations=[urim.UrimRegistration(definition, lock)],
            )
            context = None if case["rate"] is None else {"site": {"callsPerMinute": case["rate"]}}
            cancel = asyncio.Event()
            if case.get("cancelled"):
                cancel.set()
            if not case.get("cancelled"):
                plan = client.explain(definition, ticket, routing_context=context)
                assert not sends
                if case["order"]:
                    assert plan.ok and plan.steps[0].tier == tier_ids[case["order"][0]]
                    assert plan.routing.rule_id == case["ruleId"]
                    if len(case["order"]) > 1:
                        outage = next(
                            branch
                            for branch in plan.steps[0].on_failure
                            if branch.reason == urim.FailureReason.PROVIDER_UNAVAILABLE
                        )
                        assert outage.steps[0].tier == OPENAI.id
            result = await client.decide(definition, ticket, routing_context=context, cancel=cancel)
            assert sends == case["order"]
            assert [attempt.tier for attempt in result.attempts] == [tier_ids[name] for name in sends]
            assert getattr(result.routing, "rule_id", None) == case["ruleId"]
            if "ineligible" in case:
                assert [step.tier_id for step in result.routing.skipped] == [
                    tier_ids[name] for name in case["ineligible"]
                ]
            assert (result.error.type if result.error else None) == case["error"]
            if result.ok:
                outcome = result.envelope.outcomes[0]
                assert isinstance(outcome, AnsweredQuestion) and isinstance(outcome.answer, ChoiceAnswer)
                assert outcome.answer.selected_option_id == "billing"
                assert urim.read_decision_envelope(to_json(result.envelope))[0]
                fallback = result.envelope.fallback
                actual = fallback.from_ if fallback is not None else None
                assert actual == (result.routing.primary_tier_id if len(case["order"]) > 1 else None)
            if case["rate"] == 499 and case["firstReply"] == 200 and not case.get("cancelled"):
                high = {"site": {"callsPerMinute": 612}}
                plan = client.explain(definition, ticket, routing_context=high)
                assert plan.ok and plan.steps[0].tier == economy.id and plan.routing.rule_id == "highVolume"
                low_result, high_result = await asyncio.gather(
                    client.decide(definition, ticket, routing_context=context),
                    client.decide(definition, ticket, routing_context=high),
                )
                assert low_result.attempts[0].tier == JEV.id
                assert high_result.attempts[0].tier == economy.id
                changed = {**inline, "selection": {**inline["selection"], "rules": to_json((later, earlier))}}
                assert urim.UrimClient(**{**deps, "routing": changed}).emit(definition).hash != emitted.hash
        assert ids == {case["lockHash"]}


@run
async def test_default_deadline_and_disable():
    d, p, a = setup()

    async def hang(c, io):
        a.calls.append(c)
        await asyncio.Event().wait()

    a.send_compiled = hang
    # Preparation is covered separately; here only the actual default timer spends the budget.
    r = await client(a, deadline_ms=5, now=lambda: 0).decide(d, {}, replace(p, on=("timeout",)))
    assert r.error.type == "all_tiers_failed" and len(a.calls) == 1
    assert [x.outcome for x in r.attempts] == ["timeout", "timeout"]
    assert [x.timing.dispatch_started for x in r.attempts] == [True, False]
    d, p, a = setup()
    assert (await client(a, deadline_ms=1).decide(d, {}, p, deadline_ms=None)).ok


@pytest.mark.parametrize("stage", ["schema", "prepare"])
@run
async def test_default_deadline_includes_preparation_before_dispatch(stage):
    d, p, a = setup()
    clock = 0

    def validate(value):
        nonlocal clock
        if stage == "schema":
            clock = 6
        return []

    def prepare(value):
        nonlocal clock
        if stage == "prepare":
            clock = 6
        return value

    d = replace(d, input=urim.json_schema_adapter({"type": "object"}, validate), prepare=prepare)
    prices = parse_price_table(
        {
            "id": "synthetic-preparation",
            "asOf": "2026-11-16",
            "url": "https://example.invalid/prices",
            "entries": {t.id: {"perCall": 0.06, "currency": "USD"} for t in d.tiers},
        }
    )
    p = replace(p, on=("timeout",), cost=urim.CostPolicy("total_estimated_exposure", 1, "USD", prices))
    r = await client(a, deadline_ms=5, now=lambda: clock).decide(d, {}, p)
    assert r.error.type == "all_tiers_failed" and not a.calls
    assert [x.outcome for x in r.attempts] == ["timeout", "timeout"]
    assert all(not x.timing.dispatch_started for x in r.attempts)
    assert all(x.cost.reserved_after == "0" and x.cost.unknown_after == 0 for x in r.attempts)


@run
async def test_raw_capture_only():
    d, p, a = setup()
    x = await client(a).decide(d, {}, p)
    d, p, a = setup()
    y = await client(a).decide(d, {}, replace(p, capture_raw=True))
    assert x.ok and y.ok and "raw" not in to_json(x.envelope) and "raw" in to_json(y.envelope)
    assert x.envelope.outcomes == y.envelope.outcomes
    assert [a.assessments for a in x.attempts] == [a.assessments for a in y.attempts]


@run
async def test_cancel_after_send_keeps_attempt_fact():
    d, p, a = setup()
    event = asyncio.Event()
    send = a.send_compiled

    async def call(c, io):
        event.set()
        return await send(c, io)

    a.send_compiled = call
    r = await client(a).decide(d, {}, p, cancel=event)
    assert r.error.type == "cancelled" and len(a.calls) == 1
    assert len(r.attempts) == 1 and r.attempts[0].outcome == "cancelled"


@run
async def test_terminal_error_in_fallback_configuration_stops_before_dispatch():
    d, p, adapter = setup()
    invalid = replace(p, on=(urim.ErrorCode.AUTH.value,))
    result = await client(adapter).decide(d, {}, invalid)
    assert result.error.type == urim.ErrorCode.INVALID_DEFINITION.value
    assert adapter.calls == []


@pytest.mark.parametrize("field", ["kind", "extra", "missing", "boolean", "quality"])
def test_reject_malformed_policy_at_import(field):
    _, policy, _ = setup()
    raw = to_json(policy)
    target = raw["targets"][0]
    if field == "kind":
        target["capability"]["questionKinds"] = ["typo"]
    elif field == "extra":
        target["capability"]["unknownField"] = "typo"
    elif field == "missing":
        del target["capability"]
    elif field == "boolean":
        raw["skipUnsupported"] = "false"
    else:
        target["quality"][0]["unknown"] = True

    with pytest.raises(UrimError) as caught:
        urim.RoutingPolicy.from_json(raw)
    assert caught.value.type == "invalid_definition"


@pytest.mark.parametrize("context", [None, {"count": float("inf")}])
@run
async def test_static_preflight_matches_decision(context):
    definition, policy, adapter = setup()
    settled = []
    sdk = urim.UrimClient(
        routing=policy,
        adapters=[] if context is None else [adapter],
        on_settled=settled.append,
    )
    plan = sdk.explain(definition, {}, routing_context=context)
    result = await sdk.decide(definition, {}, routing_context=context)
    await sdk.flush()

    assert result.error.type == ("invalid_definition" if context is None else "invalid_input")
    assert not plan.ok and plan.error.type == result.error.type
    assert len(settled) == 1 and not adapter.calls


def test_round_trip_default_endpoint_for_cross_port_routing():
    _, policy, _ = setup()
    raw = to_json(policy)
    del raw["targets"][0]["endpoint"]
    serialized = to_json(urim.RoutingPolicy.from_json(raw))
    assert serialized["targets"][0]["endpoint"] is None
    assert urim.RoutingPolicy.from_json(serialized).targets[0].endpoint is None

    serialized["targets"][0]["endpoint"] = False
    with pytest.raises(UrimError):
        urim.RoutingPolicy.from_json(serialized)


@pytest.mark.parametrize("version", ["1.13.0", "1.14.0", "1.16.0"])
@run
async def test_jev_version_binds_only_its_own_capability_through_planning_and_dispatch(version):
    registry = Path(__file__).resolve().parents[2] / "conformance/built-in-providers.json"
    entry = json.loads(registry.read_text())["systemone"]
    provider = entry["provider"]
    definition = urim.define_decision(
        contract="versioned@1",
        input=urim.json_schema_adapter({"type": "object"}, lambda v: []),
        questions=[urim.Noul(id="flag", instructions="Flag?")],
        tiers=[{"provider": provider, "model": "jev"}],
    )
    wire = "jev-" + version
    calls = []

    def handler(request):
        calls.append(json.loads(request.content)["model"])
        return httpx.Response(
            200,
            json={
                "model": wire,
                "usage": {"input_tokens": 1, "output_tokens": 1},
                "answers": {"flag": {"type": "noul", "noul": 0.9}},
            },
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:

        def make_client(model):
            capability = replace(profile(JEV), provider=provider, endpoint=entry["endpoint"], model=model)
            target = urim.RoutingTarget(f"{provider}/jev@{version}", capability)
            return urim.UrimClient(
                routing=urim.RoutingPolicy((target,)),
                env={},
                credentials={provider: "fixture-only"},
                http=http,
            )

        wrong = make_client("jev-1.14.0" if version == "1.16.0" else "jev-1.16.0")
        rejected = await wrong.decide(definition, {})
        assert rejected.error.type == "invalid_definition"
        assert not rejected.attempts

        app = make_client(wire)
        plan = app.explain(definition, {})
        assert plan.ok, plan.error
        assert not calls
        result = await app.decide(definition, {})
        assert result.ok, result.error
        assert calls == [wire]
        assert result.envelope.model_identity.requested == wire
