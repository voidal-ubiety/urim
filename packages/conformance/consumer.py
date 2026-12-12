"""Run as an application against the installed package root with a mock HTTP transport."""

import asyncio
import json
from dataclasses import replace

import httpx
import urim
from urim import (
    AcceptanceMode,
    CapabilityProfile,
    CapabilitySupport,
    ChoiceQuestion,
    ClientMode,
    ErrorCode,
    FailureReason,
    HookIds,
    Issue,
    NativeCamp,
    OutcomeStatus,
    Provider,
    QuestionKind,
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
    json_schema_adapter,
    parse_execution_lock,
    read_decision_envelope,
    serialize_execution_lock,
)
from urim.boundary import to_json
from urim.decision_types import AnsweredV2, ChoiceAnswerV2


async def main() -> None:
    model = "jev-latest"
    endpoint = "https://api.typesafe.ai/v1/systemone"
    options = (
        QuestionOption("billing", "Payments and invoices"),
        QuestionOption("technical", "Application or integration problems"),
        QuestionOption("fraud", "Suspected fraudulent activity"),
    )
    definition = define_decision(
        contract="support.triage",
        input=json_schema_adapter(
            {
                "type": "object",
                "properties": {"text": {"type": "string"}},
                "required": ["text"],
            },
            lambda value: (
                []
                if isinstance(value, dict) and isinstance(value.get("text"), str)
                else [Issue("text", "Expected text")]
            ),
        ),
        tiers=[{"provider": Provider.TYPESAFE, "model": model}],
        questions=[
            ChoiceQuestion(
                id="team",
                instructions="Choose the team.",
                options=options,
            )
        ],
    )
    caller_headers: dict[str, str] = {}
    capability = CapabilityProfile(
        id="triage-fixture",
        revision="1",
        profile="urim/poc-1",
        adapter_revision="urim/request-1",
        provider=Provider.TYPESAFE,
        family=NativeCamp.SYSTEMONE.value,
        model=model,
        endpoint=endpoint,
        api_version=None,
        feature_headers=caller_headers,
        support=CapabilitySupport.SUPPORTED.value,
        question_kinds=(QuestionKind.CHOICE.value,),
        max_questions=1,
        max_choice_options=3,
        max_ordinal_levels=None,
        sources=("https://example.invalid/support-triage",),
    )
    target = RoutingTarget(
        tier_id=f"typesafe/{model}@fixture-1",
        capability=capability,
        endpoint=endpoint,
    )
    rule = RoutingRule(
        id="highVolume",
        field="site.callsPerMinute",
        at_least=500,
        tier_id=target.tier_id,
    )
    on_failure: tuple[RoutingFallback, ...] = ()
    routing = RoutingPolicy(
        targets=(target,),
        selection=RoutingSelection(
            rules=(rule,),
            otherwise=target.tier_id,
            on_failure=on_failure,
        ),
        acceptance=AcceptanceMode.STRICT.value,
    )
    sends = 0

    async def send(request: httpx.Request) -> httpx.Response:
        nonlocal sends
        sends += 1
        assert str(request.url) == endpoint
        assert request.headers["authorization"] == "Bearer fixture-only"
        assert b"callsPerMinute" not in request.content
        return httpx.Response(
            200,
            json={
                "model": "jev-1.14.0",
                "usage": {"input_tokens": 8, "output_tokens": 0},
                "answers": {
                    "team": {
                        "type": "choice",
                        "choice": "billing",
                        "confidence": 0.65,
                        "probabilities": {
                            "billing": 0.8,
                            "technical": 0.15,
                            "fraud": 0.05,
                        },
                    },
                },
            },
        )

    ticket = {"text": "I was charged twice."}
    async with httpx.AsyncClient(transport=httpx.MockTransport(send)) as http:
        credentials = {str(Provider.TYPESAFE): "fixture-only"}
        unbound = UrimClient(
            routing=routing,
            credentials=credentials,
            http=http,
        ).emit(definition)
        assert unbound.limitations == ("unbound callback: input", "unbound callback: transport")
        try:
            create_execution_lock(unbound)
        except UrimError as error:
            assert error.type == ErrorCode.LOCK_VIOLATION.value
        else:
            raise AssertionError("Expected lock_violation for unbound callbacks")
        assert sends == 0

        assert HookIds.__name__ == "HookIds"
        assert not hasattr(urim, "HookIdsV2")
        assert not hasattr(RoutingPolicy, "builder")
        hook_ids = HookIds(input="ticket-1", transport="mock-1")
        client = UrimClient(
            routing=routing,
            credentials=credentials,
            http=http,
            hook_ids=hook_ids,
        )
        emitted = client.emit(definition)
        imported = RoutingPolicy.from_json(json.loads(json.dumps(to_json(routing))))
        json_client = UrimClient(
            routing=imported,
            credentials=credentials,
            http=http,
            hook_ids=hook_ids,
        )
        assert json_client.emit(definition).hash == emitted.hash
        serialized = serialize_execution_lock(create_execution_lock(emitted))
        lock = parse_execution_lock(json.loads(serialized))
        assert lock.ok
        assert lock.value.contract.hash == emitted.hash
        assert serialize_execution_lock(lock.value) == serialized
        production = UrimClient(
            routing=routing,
            credentials=credentials,
            http=http,
            hook_ids=hook_ids,
            mode=ClientMode.PROD.value,
            registrations=[UrimRegistration(definition, lock.value)],
        )
        caller_headers["x-fixture-change"] = "after construction"
        assert production.emit(definition).hash == emitted.hash
        plan = production.explain(definition, ticket, routing_context={"site": {"callsPerMinute": 612}})
        assert plan.ok and getattr(plan.routing, "rule_id", None) == rule.id
        assert plan.steps[0].tier == target.tier_id and sends == 0
        result = await production.decide(definition, ticket, routing_context={"site": {"callsPerMinute": 499}})
        held = replace(capability, support=CapabilitySupport.UNKNOWN.value, feature_headers={})
        held_client = UrimClient(routing=RoutingPolicy((replace(target, capability=held),)), http=http)
        denied = await held_client.decide(definition, ticket)
        assert denied.error is not None and denied.error.type == ErrorCode.INVALID_DEFINITION.value
    assert result.ok and result.envelope is not None, result
    assert sends == len(result.attempts) == 1
    team = result.envelope.outcomes[0]
    assert isinstance(team, AnsweredV2) and team.status == OutcomeStatus.ANSWERED.value
    assert isinstance(team.answer, ChoiceAnswerV2) and team.answer.selected_option_id == "billing"
    assert json.dumps(FailureReason.PROVIDER_UNAVAILABLE) == '"provider_unavailable"'
    assert read_decision_envelope(json.loads(json.dumps(to_json(result.envelope))))[0]
    print(team.answer.selected_option_id, len(result.attempts))


if __name__ == "__main__":
    asyncio.run(main())
