import pytest

from urim import (
    ChoiceQuestion,
    ErrorCode,
    FlowBranch,
    QuestionOption,
    UrimError,
    define_decision_flow,
    json_schema_adapter,
)


def test_packs_a_shared_choice_once_and_snapshots_the_requested_evidence() -> None:
    shared = FlowBranch[str, str](
        question=ChoiceQuestion(
            id="shared",
            instructions="Choose an option",
            options=(QuestionOption("left", "Left"), QuestionOption("right", "Right")),
        ),
        cases={"left": "manual", "right": "done"},
    )
    start = FlowBranch[str, str](
        question=ChoiceQuestion(
            id="start",
            instructions="Choose an option",
            options=(QuestionOption("left", "Left"), QuestionOption("right", "Right")),
        ),
        cases={"left": shared, "right": shared},
    )
    schema = json_schema_adapter({"type": "object"}, lambda _: [])
    tiers = ({"provider": "fake-systemone", "model": "fixture"},)
    required = ["shared"]
    flow = define_decision_flow(
        contract="flow.compile",
        input=schema,
        tiers=tiers,
        start=start,
        required_native_confidence=required,
    )
    required[0] = "start"
    assert flow.packed_question_ids == ("start", "shared")
    assert flow._required_native_confidence == ("shared",)
    with pytest.raises(UrimError) as failure:
        define_decision_flow(
            contract="flow.compile",
            input=schema,
            tiers=tiers,
            start=start,
            required_native_confidence=("unknown",),
        )
    assert failure.value.type == ErrorCode.INVALID_DEFINITION.value
