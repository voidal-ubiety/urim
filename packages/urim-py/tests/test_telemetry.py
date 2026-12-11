import asyncio
import json
import os
from dataclasses import replace
from pathlib import Path

import httpx
import pytest
from opentelemetry import trace
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
from opentelemetry.trace import StatusCode

from urim import (
    BinaryCriteria,
    BinaryQuestion,
    CapabilityProfile,
    ChoiceQuestion,
    ErrorCode,
    FailureReason,
    FlowBranch,
    HookIds,
    QuestionOption,
    RoutingFallback,
    RoutingPolicy,
    RoutingRule,
    RoutingSelection,
    RoutingTarget,
    UrimClient,
    UrimError,
    UrimRegistration,
    create_execution_lock,
    define_decision,
    define_decision_flow,
    json_schema_adapter,
    serialize_execution_lock,
)
from urim.boundary import to_json
from urim.telemetry import open_telemetry

scopes = json.loads((Path(__file__).parents[2] / "conformance/built-in-providers.json").read_text())
jev, openai = scopes["systemone"], scopes["decisions"]


def target(scope, family):
    provider, model, endpoint = (scope[key] for key in ("provider", "selector", "endpoint"))
    return RoutingTarget(
        tier_id=f"{provider}/{model}@fixture",
        endpoint=endpoint,
        capability=CapabilityProfile(
            "telemetry-fixture",
            "1",
            "urim/poc-1",
            "urim/request-1",
            provider,
            family,
            model,
            endpoint,
            None,
            {},
            "supported",
            ("binary",),
            1,
            None,
            None,
            ("https://example.invalid/telemetry-fixture",),
        ),
    )


targets = (target(jev, "systemone"), target(openai, "decisions"))
routing = RoutingPolicy(
    targets=targets,
    selection=RoutingSelection(
        rules=(),
        otherwise=targets[0].tier_id,
        on_failure=(RoutingFallback(reason=FailureReason.PROVIDER_UNAVAILABLE.value, tier_id=targets[1].tier_id),),
    ),
)
definition = define_decision(
    contract="private-contract-marker",
    tiers=[{"provider": scope["provider"], "model": scope["selector"]} for scope in (jev, openai)],
    input=json_schema_adapter({"type": "object"}, lambda _: []),
    questions=(
        BinaryQuestion(
            id="flag",
            instructions="private-question-marker",
            criteria=None,
        ),
    ),
)
credentials = {scope["provider"]: "private-key-marker" for scope in (jev, openai)}
recovery, terminal = "private-recovered-input", "private-terminal-input"


def application_telemetry(tracer):
    return open_telemetry(
        start_span=tracer.start_span,
        use_span=lambda span: trace.use_span(span, record_exception=False, set_status_on_exception=False),
        mark_error=lambda span: span.set_status(StatusCode.ERROR),
    )


def test_overlapping_decisions_have_distinct_active_parents():
    async def run():
        exporter = InMemorySpanExporter()
        provider = TracerProvider()
        provider.add_span_processor(SimpleSpanProcessor(exporter))
        tracer = provider.get_tracer("application")
        parents = (tracer.start_span("parent.recovered"), tracer.start_span("parent.terminal"))
        observations = []
        gate = asyncio.Event()
        jev_sends = 0

        async def fetch(request):
            nonlocal jev_sends
            body = json.loads(request.content)
            jev_send = str(request.url) == jev["endpoint"]
            scenario = body["state"]["text"] if jev_send else body["input"][0]["content"][0]["data"]["text"]
            observations.append((scenario, trace.get_current_span().get_span_context(), request.content))
            if jev_send:
                jev_sends += 1
                if jev_sends == 2:
                    gate.set()
                await gate.wait()
                return httpx.Response(529 if scenario == recovery else 401, json={})
            assert str(request.url) == openai["endpoint"]
            return httpx.Response(
                200,
                json={
                    "model": openai["reportedModel"],
                    "answers": [
                        {
                            "type": "predicate",
                            "name": "flag",
                            "probability": 0.9,
                        }
                    ],
                    "usage": {"input_tokens": 1, "output_tokens": 0},
                    "raw": "private-response-marker",
                },
            )

        try:
            async with httpx.AsyncClient(transport=httpx.MockTransport(fetch)) as http:
                client = UrimClient(
                    routing=routing,
                    credentials=credentials,
                    http=http,
                    telemetry=application_telemetry(tracer),
                )

                async def decide(scenario, parent):
                    with trace.use_span(parent, end_on_exit=True):
                        result = await client.decide(definition, {"text": scenario})
                        assert trace.get_current_span() is parent
                        return result

                recovered, rejected = await asyncio.wait_for(
                    asyncio.gather(decide(recovery, parents[0]), decide(terminal, parents[1])),
                    timeout=3,
                )
            assert not trace.get_current_span().get_span_context().is_valid
            assert recovered.ok
            assert [attempt.outcome for attempt in recovered.attempts] == [ErrorCode.PROVIDER_UNAVAILABLE.value, "ok"]
            assert not rejected.ok and rejected.error.type == ErrorCode.AUTH.value
            assert [attempt.outcome for attempt in rejected.attempts] == [ErrorCode.AUTH.value]
            assert len(observations) == 3

            spans = [span for span in exporter.get_finished_spans() if span.name == "urim.decide"]
            assert len(spans) == 2, "one decision span per overlapping invocation"
            scrubbed = []
            for index, (scenario, parent) in enumerate(zip((recovery, terminal), parents, strict=True)):
                span = next(item for item in spans if item.parent == parent.get_span_context())
                assert span.context.trace_id == parent.get_span_context().trace_id
                for request in (item for item in observations if item[0] == scenario):
                    assert request[1] == span.context
                events = ["urim.attempt", "urim.fallback", "urim.attempt"] if index == 0 else ["urim.attempt"]
                assert [event.name for event in span.events] == events
                assert span.attributes["urim.decision.outcome"] == ("success" if index == 0 else "failure")
                assert span.status.status_code == (StatusCode.UNSET if index == 0 else StatusCode.ERROR)
                assert span.attributes.get("error.type") == (None if index == 0 else "auth")
                assert span.attributes.get("urim.decision.recovered") == (True if index == 0 else None)

                def attempt(tier_index, outcome):
                    return {
                        "urim.tier.index": tier_index,
                        "urim.attempt.outcome": outcome,
                        "urim.attempt.adapter_entered": True,
                    }

                assert [dict(event.attributes) for event in span.events] == (
                    [
                        attempt(0, "provider_unavailable"),
                        {
                            "urim.fallback.from_index": 0,
                            "urim.fallback.to_index": 1,
                            "urim.fallback.reason": "provider_unavailable",
                        },
                        attempt(1, "ok"),
                    ]
                    if index == 0
                    else [attempt(0, "auth")]
                )
                evidence = {
                    "name": span.name,
                    "attributes": dict(span.attributes),
                    "events": [{"name": event.name, "attributes": dict(event.attributes)} for event in span.events],
                    "status": span.status.status_code.name,
                }
                assert span.status.description is None
                assert "private-" not in json.dumps(evidence)
                scrubbed.append(evidence)
            if path := os.environ.get("URIM_TELEMETRY_EVIDENCE"):
                sorted_results = sorted(scrubbed, key=lambda item: item["attributes"]["urim.decision.outcome"])
                Path(path).write_text(json.dumps(sorted_results, indent=2) + "\n")
        finally:
            provider.shutdown()

    asyncio.run(run())


@pytest.fixture
def capture():
    exporter = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    try:
        yield provider.get_tracer("application"), exporter
    finally:
        provider.shutdown()


def test_skip_early_error_and_cancel_end_one_span_each(capture):
    tracer, exporter = capture

    async def run():
        sends = 0
        dispatch = asyncio.Event()

        async def fetch(_request):
            nonlocal sends
            sends += 1
            dispatch.set()
            await asyncio.Event().wait()

        async with httpx.AsyncClient(transport=httpx.MockTransport(fetch)) as http:
            telemetry = application_telemetry(tracer)
            single = UrimClient(
                routing=RoutingPolicy(targets=(targets[1],), skip_unsupported=True),
                telemetry=telemetry,
                credentials=credentials,
                http=http,
            )
            incompatible = define_decision(
                contract=definition.contract,
                input=definition.input,
                tiers=[{"provider": openai["provider"], "model": openai["selector"]}],
                questions=(
                    BinaryQuestion(
                        id="flag",
                        instructions="private-criteria-marker",
                        criteria=BinaryCriteria(yes="yes marker", no="no marker"),
                    ),
                ),
            )
            skipped = await single.decide(incompatible, {})
            assert [attempt.outcome for attempt in skipped.attempts] == ["skipped_unsupported"]
            assert sends == 0

            client = UrimClient(
                routing=routing,
                telemetry=telemetry,
                credentials=credentials,
                http=http,
            )
            early = await client.decide(definition, {}, routing_context=[])
            assert not early.ok and early.error.type == ErrorCode.INVALID_INPUT.value
            cancel = asyncio.Event()
            cancel.set()
            pre = await client.decide(definition, {}, cancel=cancel)
            assert not pre.ok and pre.error.type == ErrorCode.CANCELLED.value
            assert sends == 0

            with tracer.start_as_current_span("cancel.parent") as parent:
                pending = asyncio.create_task(client.decide(definition, {}))
                await asyncio.wait_for(dispatch.wait(), timeout=3)
                pending.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await pending
                assert trace.get_current_span() is parent

            assert sends == 1
            boom = RuntimeError("private-thrown-marker")

            def broken_clock():
                raise boom

            exceptional = UrimClient(
                routing=routing,
                telemetry=telemetry,
                credentials=credentials,
                http=http,
                now=broken_clock,
            )
            with pytest.raises(RuntimeError) as raised:
                await exceptional.decide(definition, {})
            assert raised.value is boom and sends == 1
            spans = [span for span in exporter.get_finished_spans() if span.name == "urim.decide"]
            assert len(spans) == 5
            assert [[event.name for event in span.events] for span in spans] == [
                ["urim.skip"],
                [],
                [],
                ["urim.attempt"],
                [],
            ]
            assert dict(spans[0].events[0].attributes) == {
                "urim.tier.index": 0,
                "urim.attempt.outcome": "skipped_unsupported",
                "urim.attempt.adapter_entered": False,
            }
            assert [span.attributes["urim.decision.outcome"] for span in spans] == [
                "failure",
                "failure",
                "cancelled",
                "cancelled",
                "failure",
            ]
            assert spans[4].attributes["error.type"] == "unexpected_error"
            assert spans[4].status.description is None
            assert spans[3].events[0].attributes["urim.attempt.outcome"] == "cancelled"
            assert not trace.get_current_span().get_span_context().is_valid

    asyncio.run(run())


def test_tracing_and_observer_failures_preserve_result_wire_dispatch_and_lock(capture):
    tracer, exporter = capture
    ends = 0

    def broken_observer(*_args, **_kwargs):
        raise RuntimeError("private-observer-marker")

    class BrokenObserver:
        def start_span(self, *args, **kwargs):
            span = tracer.start_span(*args, **kwargs)
            span.add_event = span.set_attribute = span.set_status = broken_observer
            end = span.end

            def broken_end():
                nonlocal ends
                ends += 1
                end()
                raise RuntimeError("private-end-marker")

            span.end = broken_end
            return span

    class BrokenStart:
        start_span = staticmethod(broken_observer)

    async def run():
        async def decide(selected):
            bodies = []

            async def fetch(request):
                bodies.append(request.content)
                return httpx.Response(
                    200,
                    json={
                        "model": jev["reportedModel"],
                        "answers": {"flag": {"type": "noul", "noul": 0.9}},
                        "usage": {"input_tokens": 1, "output_tokens": 0},
                    },
                )

            async with httpx.AsyncClient(transport=httpx.MockTransport(fetch)) as http:
                client = UrimClient(
                    routing=routing,
                    credentials=credentials,
                    http=http,
                    now=lambda: 0,
                    hook_ids=HookIds(
                        input="input-fixture",
                        transport="transport-fixture",
                        clock="clock-fixture",
                    ),
                    telemetry=None if selected is None else application_telemetry(selected),
                )
                lock = serialize_execution_lock(create_execution_lock(client.emit(definition)))
                result = await client.decide(definition, {"text": "private-equality-input"})
                assert result.ok
                assert len(bodies) == 1
                return lock, to_json(result), bodies

        outcomes = await asyncio.gather(
            *(decide(selected) for selected in (None, tracer, BrokenObserver(), BrokenStart()))
        )
        assert all(outcome == outcomes[0] for outcome in outcomes)
        assert ends == 1
        assert len([span for span in exporter.get_finished_spans() if span.name == "urim.decide"]) == 2

    asyncio.run(run())


def test_out_of_contract_adapter_error_code_is_bounded(capture):
    tracer, exporter = capture

    class Adapter:
        provider = jev["provider"]
        credential_env = None

        async def send_compiled(self, _compiled, _io):
            error = UrimError("auth", "private-adapter-message")
            object.__setattr__(error, "type", "private-code-marker")
            raise error

    client = UrimClient(
        routing=routing,
        credentials=credentials,
        adapters=[Adapter()],
        telemetry=application_telemetry(tracer),
    )
    result = asyncio.run(client.decide(definition, {"text": "private-test-input"}))
    assert not result.ok
    (span,) = exporter.get_finished_spans()
    assert span.attributes["error.type"] == "unknown_error"
    assert span.events[0].attributes["urim.attempt.outcome"] == "unknown_error"


def test_conditional_unsupported_routing_skip_precedes_dispatch(capture):
    tracer, exporter = capture
    conditional = RoutingPolicy(
        targets=targets,
        skip_unsupported=True,
        selection=RoutingSelection(
            otherwise=targets[0].tier_id,
            on_failure=(),
            rules=(
                RoutingRule(
                    id="peak",
                    field="callsPerMinute",
                    at_least=500,
                    tier_id=targets[1].tier_id,
                ),
            ),
        ),
    )
    authored = define_decision(
        contract=definition.contract,
        input=definition.input,
        tiers=definition.tiers,
        questions=(
            BinaryQuestion(
                id="flag",
                instructions="Check the ticket.",
                criteria=BinaryCriteria(yes="Needs attention", no="Routine"),
            ),
        ),
    )
    sends = 0

    async def fetch(request):
        nonlocal sends
        assert str(request.url) == jev["endpoint"]
        sends += 1
        return httpx.Response(
            200,
            json={
                "model": jev["reportedModel"],
                "answers": {"flag": {"type": "noul", "noul": 0.9}},
                "usage": {"input_tokens": 1, "output_tokens": 0},
            },
        )

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(fetch)) as http:
            client = UrimClient(
                routing=conditional,
                credentials=credentials,
                http=http,
                telemetry=application_telemetry(tracer),
            )
            return await client.decide(authored, {}, routing_context={"callsPerMinute": 612})

    result = asyncio.run(run())
    assert result.ok and sends == 1
    assert [(skip.tier_id, skip.reason) for skip in result.routing.skipped] == [(targets[1].tier_id, "unsupported")]
    assert [attempt.outcome for attempt in result.attempts] == ["ok"]
    (span,) = exporter.get_finished_spans()
    assert [(event.name, dict(event.attributes)) for event in span.events] == [
        (
            "urim.skip",
            {
                "urim.tier.index": 1,
                "urim.attempt.outcome": "skipped_unsupported",
                "urim.attempt.adapter_entered": False,
            },
        ),
        (
            "urim.attempt",
            {
                "urim.tier.index": 0,
                "urim.attempt.outcome": "ok",
                "urim.attempt.adapter_entered": True,
            },
        ),
    ]


def test_traces_whole_flow_fallback_and_rejects_production_before_sending(capture):
    tracer, exporter = capture
    question_ids = ("ticket_kind", "card_status", "refund_destination")

    def branch(question_id, child):
        return FlowBranch[str, str](
            question=ChoiceQuestion(
                id=question_id,
                instructions="Choose one",
                options=(QuestionOption("left", "Left"), QuestionOption("right", "Right")),
            ),
            cases={"left": child, "right": "billing"},
        )

    start = branch(question_ids[0], branch(question_ids[1], branch(question_ids[2], "manual_review")))
    flow = define_decision_flow(
        contract="trace.flow",
        input=json_schema_adapter({"type": "object"}, lambda _: []),
        tiers=definition.tiers,
        start=start,
    )
    flow_routing = replace(
        routing,
        targets=tuple(
            replace(
                t,
                capability=replace(
                    t.capability,
                    question_kinds=("choice",),
                    max_questions=3,
                    max_choice_options=2,
                ),
            )
            for t in targets
        ),
    )

    async def run():
        sends = []

        async def fetch(request):
            assert trace.get_current_span().is_recording()
            primary = str(request.url) == jev["endpoint"]
            sends.append(str(request.url))
            payload = json.loads(request.content)
            ids = tuple(payload["questions"]) if primary else tuple(q["name"] for q in payload["questions"])
            assert ids == question_ids
            if primary:
                return httpx.Response(503, json={})
            return httpx.Response(
                200,
                json={
                    "model": openai["reportedModel"],
                    "answers": [
                        {
                            "name": name,
                            "type": "choice",
                            "choice": "left",
                            "confidence": 0.8,
                            "probabilities": [
                                {"value": "left", "probability": 0.8},
                                {"value": "right", "probability": 0.2},
                            ],
                        }
                        for name in question_ids
                    ],
                    "usage": {"input_tokens": 1, "output_tokens": 0},
                },
            )

        async with httpx.AsyncClient(transport=httpx.MockTransport(fetch)) as http:
            options = dict(
                routing=flow_routing,
                credentials=credentials,
                http=http,
                telemetry=application_telemetry(tracer),
                hook_ids=HookIds(input="flow-input", transport="flow-transport"),
            )
            dev = UrimClient(**options)
            lock = create_execution_lock(dev.emit(flow._definition))
            ticket = {"text": "trace fixture"}
            result = await dev.decide(flow, ticket)
            assert result.ok, result.error
            assert result.disposition == "manual_review"
            assert sends == [jev["endpoint"], openai["endpoint"]]

            prod = UrimClient(
                **options,
                mode="prod",
                registrations=(UrimRegistration(flow._definition, lock),),
            )
            plan = prod.explain(flow, ticket)
            rejection = await prod.decide(flow, ticket)
            assert not plan.ok and plan.error.type == ErrorCode.LOCK_VIOLATION.value
            assert not rejection.ok and rejection.error.type == ErrorCode.LOCK_VIOLATION.value
            assert not rejection.attempts and rejection.envelope is None
            assert len(sends) == 2
        spans = exporter.get_finished_spans()
        assert len(spans) == 2
        assert [event.name for event in spans[0].events] == ["urim.attempt", "urim.fallback", "urim.attempt"]
        assert spans[0].attributes["urim.decision.recovered"] is True
        assert not spans[1].events
        assert spans[1].attributes["error.type"] == ErrorCode.LOCK_VIOLATION.value

    asyncio.run(run())
