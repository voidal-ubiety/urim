"""Run the same first-user journey from an installed wheel with a scripted provider."""

import asyncio
import json
from enum import StrEnum
from typing import assert_type

import httpx
from urim import (
    CapabilityProfile,
    CapabilityProfileVersion,
    CapabilitySupport,
    ChoiceQuestion,
    DecisionResult,
    ErrorCode,
    Issue,
    NativeCamp,
    Provider,
    QuestionKind,
    QuestionOption,
    RequestAdapterRevision,
    RoutingPolicy,
    RoutingTarget,
    UrimClient,
    define_decision,
    json_schema_adapter,
    read_answer,
)


class Queue(StrEnum):
    BILLING = "billing"
    TECHNICAL = "technical"
    FRAUD = "fraud"


async def main() -> None:
    provider = Provider.TYPESAFE
    model = "jev-latest"
    endpoint = "https://api.typesafe.ai/v1/systemone"
    team = ChoiceQuestion(
        id="team",
        instructions="Choose the team.",
        options=(
            QuestionOption(Queue.BILLING, "Payments and invoices"),
            QuestionOption(Queue.TECHNICAL, "Application or integration problems"),
            QuestionOption(Queue.FRAUD, "Suspected fraudulent activity"),
        ),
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
                else [Issue("text", "Expected a ticket message")]
            ),
        ),
        questions=[team],
        tiers=[{"provider": provider, "model": model}],
    )
    capability = CapabilityProfile(
        id="triage-fixture",
        revision="1",
        profile=CapabilityProfileVersion.POC_1.value,
        adapter_revision=RequestAdapterRevision.REQUEST_1.value,
        provider=provider,
        family=NativeCamp.SYSTEMONE.value,
        model=model,
        endpoint=endpoint,
        api_version=None,
        feature_headers={},
        support=CapabilitySupport.SUPPORTED.value,
        question_kinds=(QuestionKind.CHOICE.value,),
        max_questions=1,
        max_choice_options=3,
        max_ordinal_levels=None,
        sources=("https://example.invalid/support-triage",),
    )
    target = RoutingTarget(f"{provider}/{model}@fixture-1", capability, endpoint=endpoint)
    routing = RoutingPolicy((target,))
    ticket = {"text": "I was charged twice."}
    sends = 0

    async def send(request: httpx.Request) -> httpx.Response:
        nonlocal sends
        sends += 1
        assert str(request.url) == endpoint
        assert request.headers["authorization"] == "Bearer fixture-only"
        payload = json.loads(request.content)
        assert payload["state"] == ticket
        assert tuple(payload["questions"]["team"]["criteria"]) == tuple(Queue)
        if sends == 2:
            return httpx.Response(401, json={})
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
                    }
                },
            },
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(send)) as http:
        client = UrimClient(
            routing=routing,
            credentials={provider: "fixture-only"},
            http=http,
        )
        result: DecisionResult = await client.decide(definition, ticket)
        assert result.ok
        answer = read_answer(result, team)
        assert answer is not None
        assert_type(answer.selected_option_id, Queue)
        assert answer.selected_option_id is Queue.BILLING
        assert sends == len(result.attempts) == 1
        absent = ChoiceQuestion(
            id="another-question",
            instructions=team.instructions,
            options=team.options,
        )
        assert read_answer(result, absent) is None

        rejected: DecisionResult = await client.decide(definition, ticket)
        assert not rejected.ok
        assert rejected.error.type == ErrorCode.AUTH.value
        assert rejected.error.status == 401 and rejected.error.tier == target.tier_id and rejected.error.message
        assert read_answer(rejected, team) is None
        assert len(rejected.attempts) == 1
        assert sends == 2
    print(
        f"{answer.selected_option_id.value} {len(result.attempts)}; "
        f"{rejected.error.type} {rejected.error.status} {len(rejected.attempts)}"
    )


if __name__ == "__main__":
    asyncio.run(main())
