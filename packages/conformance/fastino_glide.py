"""Exercise the hosted GLiDE choice route using only an installed wheel and scripted HTTP."""

import asyncio
import json
from enum import StrEnum
from pathlib import Path
from typing import assert_type

import httpx
import urim as u
from urim.adapters import fastino_glide


class Queue(StrEnum):
    BILLING = "billing"
    TECHNICAL = "technical"
    FRAUD = "fraud"


async def main() -> None:
    fixture = json.loads(Path(__file__).with_name("fastino-glide.json").read_bytes())
    endpoint = fixture["endpoint"]
    request = fixture["request"]
    provider = u.Provider.FASTINO
    model = "fastino/GLiDE"
    question = request["questions"]["team"]
    team = u.ChoiceQuestion(
        id="team",
        instructions=question["instructions"],
        options=tuple(u.QuestionOption(q, question["criteria"][q]) for q in Queue),
    )
    definition = u.define_decision(
        contract="support.triage",
        input=u.json_schema_adapter(
            {"type": "object"},
            lambda value: (
                [] if isinstance(value, dict) and isinstance(value.get("text"), str)
                else [u.Issue("text", "Expected text")]
            ),
        ),
        questions=[team],
        tiers=[{"provider": provider, "model": model}],
    )
    capability = u.CapabilityProfile(
        id="fastino-text-choice",
        revision="1",
        profile=u.CapabilityProfileVersion.POC_1.value,
        adapter_revision=u.RequestAdapterRevision.REQUEST_1.value,
        provider=provider,
        family=u.NativeCamp.SYSTEMONE.value,
        model=model,
        endpoint=endpoint,
        api_version=None,
        feature_headers={},
        support=u.CapabilitySupport.SUPPORTED.value,
        question_kinds=(u.QuestionKind.CHOICE.value,),
        max_questions=1,
        max_choice_options=3,
        max_ordinal_levels=None,
        sources=(fixture["provenance"]["interface"],),
    )
    target = u.RoutingTarget(f"{provider}/{model}@fixture", capability, endpoint=endpoint)
    sends = 0
    status = 200
    response = fixture["reply"]

    def send(req: httpx.Request) -> httpx.Response:
        nonlocal sends
        sends += 1
        assert str(req.url) == endpoint and req.method == "POST"
        assert req.headers["x-api-key"] == "fixture-only" and "authorization" not in req.headers
        assert json.loads(req.content) == request
        return httpx.Response(status, json=response, headers={"retry-after": "3"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(send)) as http:
        client = u.UrimClient(
            routing=u.RoutingPolicy((target,)),
            adapters=[fastino_glide()],
            env={"FASTINO_API_KEY": "fixture-only"},
            http=http,
        )
        result = await client.decide(definition, request["state"])
        assert result.ok
        answer = u.read_answer(result, team)
        assert answer is not None
        assert_type(answer.selected_option_id, Queue)
        assert answer.selected_option_id is Queue.BILLING
        assert sends == len(result.attempts) == 1
        identity = result.envelope.model_identity
        assert (identity.requested, identity.returned, identity.resolved) == (model, "glide", None)
        outcome = result.envelope.outcomes[0]
        assert outcome.status == "answered" and outcome.answer.kind == u.QuestionKind.CHOICE.value
        assert outcome.answer.confidence.value == 0.75
        assert outcome.answer.confidence.source == "native"
        assert outcome.answer.distribution is not None
        assert [p.probability for p in outcome.answer.distribution] == [0.85, 0.1, 0.05]
        print(answer.selected_option_id.value, sends)

        invalid = await client.decide(definition, {"text": 1})
        assert not invalid.ok and invalid.error.type == u.ErrorCode.INVALID_INPUT.value
        assert sends == 1
        for status, expected in (
            (401, u.ErrorCode.AUTH),
            (425, u.ErrorCode.PROVIDER_UNAVAILABLE),
            (429, u.ErrorCode.RATE_LIMITED),
        ):
            response = {}
            rejected = await client.decide(definition, request["state"])
            assert not rejected.ok and rejected.error.type == expected.value
            assert len(rejected.attempts) == 1
            if status != 401:
                assert rejected.error.retry_after_ms == 3000

        status = 200
        reply = fixture["reply"]
        choice = reply["answers"]["team"]
        missing = dict(choice)
        del missing["probabilities"]
        for response in (
            {**reply, "answers": {"team": missing}},
            {**reply, "answers": {"team": {**choice, "choice": "foreign"}}},
            {**reply, "model": "another-engine"},
            {**reply, "answers": {"team": {**choice, "confidence": 0.85}}},
        ):
            rejected = await client.decide(definition, request["state"])
            assert not rejected.ok and rejected.error.type == u.ErrorCode.NONCONFORMANT_RESPONSE.value
        assert sends == 8


if __name__ == "__main__":
    asyncio.run(main())
