import asyncio
import json
from dataclasses import replace
from enum import StrEnum

import httpx
from fake_systemone import FAKE_PROVIDER, FAKE_SYSTEMONE

from urim import (
    BinaryCriteria,
    BinaryQuestion,
    CapabilitySupport,
    ChoiceQuestion,
    NativeCamp,
    OrdinalQuestion,
    QuestionKind,
    QuestionOption,
    UrimClient,
    define_decision,
    json_schema_adapter,
    read_answer,
)
from urim.adapters import http_adapter
from urim.decision_types import AnsweredV2, OrdinalAnswerV2


class Queue(StrEnum):
    BILLING = "billing"
    HUMAN = "human"


class Level(StrEnum):
    LOW = "low"
    HIGH = "high"


def test_ordinary_client_preserves_caller_enum_selections_and_rejects_unknown_ids() -> None:
    endpoint = FAKE_SYSTEMONE.url
    model = "jev-latest"
    binary = BinaryQuestion(
        id="flag",
        instructions="Review?",
        criteria=BinaryCriteria(yes="Report needs review", no="Routine"),
    )
    choice = ChoiceQuestion(
        id="team",
        instructions="Choose the queue.",
        options=(QuestionOption(Queue.BILLING, "Payment"), QuestionOption(Queue.HUMAN, "Review")),
    )
    ordinal = OrdinalQuestion(
        id="severity",
        instructions="Rate the impact.",
        levels=(QuestionOption(Level.LOW, "Can wait"), QuestionOption(Level.HIGH, "Urgent")),
    )
    definition = define_decision(
        contract="support.triage",
        tiers=[{"provider": FAKE_PROVIDER, "model": model}],
        questions=[binary, choice, ordinal],
        input=json_schema_adapter({"type": "object"}, lambda _: []),
    )
    target = {
        "tierId": f"{FAKE_PROVIDER}/{model}@fixture-1",
        "endpoint": endpoint,
        "capability": {
            "id": "triage",
            "revision": "1",
            "profile": "urim/poc-1",
            "adapterRevision": "urim/request-1",
            "provider": FAKE_PROVIDER,
            "model": model,
            "endpoint": endpoint,
            "family": NativeCamp.SYSTEMONE.value,
            "apiVersion": None,
            "featureHeaders": {},
            "support": CapabilitySupport.SUPPORTED.value,
            "questionKinds": [QuestionKind.BINARY.value, QuestionKind.CHOICE.value, QuestionKind.ORDINAL.value],
            "maxQuestions": 3,
            "maxChoiceOptions": 2,
            "maxOrdinalLevels": 2,
            "sources": [endpoint],
        },
    }
    calls = []

    async def send(request):
        calls.append(json.loads(request.content))
        return httpx.Response(
            200,
            json={
                "model": "jev-1.14.0",
                "usage": {"input_tokens": 5, "output_tokens": 0},
                "answers": {
                    "flag": {"type": "noul", "noul": 0.95},
                    "team": {
                        "type": "choice",
                        "choice": "billing",
                        "confidence": 0.9,
                        "probabilities": {"billing": 0.9, "human": 0.1},
                    },
                    "severity": {
                        "type": "score",
                        "score": 0.8,
                        "confidence": 0.9,
                        "legend": {"0": "Can wait", "1": "Urgent"},
                        "probabilities": {"0": 0.2, "1": 0.8},
                    },
                },
            },
        )

    async def decide():
        async with httpx.AsyncClient(transport=httpx.MockTransport(send)) as http:
            client = UrimClient(
                routing={"targets": [target]},
                adapters=[http_adapter(FAKE_SYSTEMONE)],
                credentials={FAKE_PROVIDER: "fixture-only"},
                http=http,
            )
            return await client.decide(definition, {"text": "synthetic"})

    result = asyncio.run(decide())
    assert result.ok
    assert len(calls) == 1
    assert calls[0]["questions"]["severity"]["criteria"] == ["Can wait", "Urgent"]
    flag = read_answer(result, binary)
    assert flag is not None and flag.selected_option_id == "yes"
    queue = read_answer(result, choice)
    assert queue is not None and queue.selected_option_id is Queue.BILLING
    severity = read_answer(result, ordinal)
    assert severity is not None and severity.selected_option_id is Level.HIGH and severity.native_value == 0.8
    assert read_answer(result, replace(choice, options=(choice.options[1],))) is None

    outcome = next(item for item in result.envelope.outcomes if item.id == ordinal.id)
    assert isinstance(outcome, AnsweredV2) and isinstance(outcome.answer, OrdinalAnswerV2)
    unavailable = replace(outcome, answer=replace(outcome.answer, selected_option_id=None, distribution=None))
    result = replace(result, envelope=replace(result.envelope, outcomes=(unavailable,)))
    severity = read_answer(result, ordinal)
    assert severity is not None and severity.selected_option_id is None and severity.native_value == 0.8
