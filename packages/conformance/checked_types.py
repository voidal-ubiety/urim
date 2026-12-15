"""Check the installed public envelope contract with strict mypy."""

from enum import StrEnum
from typing import assert_type

from urim import (
    AcceptanceMode,
    AcceptanceStatus,
    Choice,
    CompiledRequest,
    DecisionAdapter,
    DecisionEnvelope,
    DecisionRequest,
    DecisionResult,
    DecisionTiming,
    Noul,
    PolicyBoundRegistration,
    PolicyClient,
    QuestionOption,
    ResolvedDefinition,
    RoutingPolicy,
    Score,
    create_policy_client,
    read_answer,
    read_boolean,
)


async def check_policy_client(
    adapter: DecisionAdapter,
    registration: PolicyBoundRegistration,
    compiled: CompiledRequest,
) -> float | None:
    client: PolicyClient = create_policy_client(
        adapters=(adapter,), registrations=(registration,)
    )
    definition: ResolvedDefinition = registration.definition
    policy: RoutingPolicy = registration.policy
    request: DecisionRequest = compiled.request
    # The normalized decision lacks the compiled wire and capability data.
    incomplete: CompiledRequest = request  # type: ignore[assignment]

    result = await client.decide(definition, request.state, policy, deadline_ms=100)
    timing = result.attempts[0].timing if result.attempts else None
    return timing.effective_timeout_ms if isinstance(timing, DecisionTiming) else None


def check_acceptance(envelope: DecisionEnvelope) -> None:
    acceptance = type(envelope.acceptance)
    for mode in (AcceptanceMode.STRICT.value, AcceptanceMode.PARTIAL.value):
        acceptance(mode=mode, status=AcceptanceStatus.ACCEPTED.value)
        acceptance(mode=mode, status=AcceptanceStatus.REJECTED.value)

    acceptance(mode=AcceptanceMode.PARTIAL.value, status=AcceptanceStatus.PARTIAL.value)
    # Strict mode only admits a completely accepted or rejected group.
    acceptance(mode=AcceptanceMode.STRICT.value, status=AcceptanceStatus.PARTIAL.value)  # type: ignore[call-overload]


class Queue(StrEnum):
    BILLING = "billing"
    SUPPORT = "support"


class Level(StrEnum):
    LOW = "low"
    HIGH = "high"


def check_questions(result: DecisionResult) -> None:
    team: Choice[Queue] = Choice(
        id="team",
        instructions="Which team?",
        options=tuple(QuestionOption(item, item.value) for item in Queue),
    )
    flag: Noul = Noul(id="urgent", instructions="Is immediate help needed?")
    impact: Score[Level] = Score(
        id="impact",
        instructions="Rate the impact.",
        levels=tuple(QuestionOption(item, item.value) for item in Level),
    )
    queue = read_answer(result, team)
    level = read_answer(result, impact)
    assert_type(read_boolean(result, flag), bool | None)
    if queue is not None:
        assert_type(queue.selected_option_id, Queue)
    if level is not None:
        assert_type(level.selected_option_id, Level | None)
        wrong: Queue | None = level.selected_option_id  # type: ignore[assignment]
    read_boolean(result, team)  # type: ignore[arg-type]
    Score(  # type: ignore[call-arg]
        id="bad",
        instructions="Rate.",
        options=team.options,
    )
