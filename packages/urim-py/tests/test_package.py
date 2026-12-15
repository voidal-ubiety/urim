"""Release metadata: the PyPI distribution and the import package are both `urim`."""

import tomllib
from pathlib import Path

PYPROJECT = Path(__file__).resolve().parents[1] / "pyproject.toml"


def test_distribution_name_is_urim() -> None:
    assert tomllib.loads(PYPROJECT.read_text())["project"]["name"] == "urim"


def test_console_script_is_urim() -> None:
    assert tomllib.loads(PYPROJECT.read_text())["project"]["scripts"] == {"urim": "urim.cli:main"}


def test_release_metadata() -> None:
    meta = tomllib.loads(PYPROJECT.read_text())
    project = meta["project"]
    assert project["version"] == "0.1.0a2"
    assert project["license"] == "Apache-2.0"
    assert project["license-files"] == ["LICENSE", "NOTICE"]
    assert project["urls"]["Repository"] == "https://github.com/voidal-ubiety/urim"
    assert project["dependencies"] == []
    assert meta["build-system"]["build-backend"] == "setuptools.build_meta"


def test_license_files_match_repository_root() -> None:
    here = PYPROJECT.parent
    for name in ("LICENSE", "NOTICE"):
        assert (here / name).read_text() == (here.parents[1] / name).read_text()


def test_registry_links_and_keywords() -> None:
    project = tomllib.loads(PYPROJECT.read_text())["project"]
    urls = project["urls"]
    assert urls["Issues"] == "https://github.com/voidal-ubiety/urim/issues"
    assert urls["Changelog"] == "https://github.com/voidal-ubiety/urim/blob/main/CHANGELOG.md"
    assert "llm" in project["keywords"]


def test_public_error_codes_and_fallback_reasons_keep_wire_values() -> None:
    import json

    from urim import ErrorCode, FailureReason, RoutingPolicy, UrimError
    from urim.errors import ERROR_TYPES

    assert {reason.value for reason in FailureReason} == {
        "acceptance_failed",
        "budget",
        "nonconformant_response",
        "provider_unavailable",
        "quota_exceeded",
        "rate_limited",
        "timeout",
    }
    assert {code.value for code in ErrorCode} == ERROR_TYPES | {"acceptance_failed"}
    assert FailureReason.PROVIDER_UNAVAILABLE.value == "provider_unavailable"
    assert ErrorCode.ACCEPTANCE_FAILED.value == FailureReason.ACCEPTANCE_FAILED.value
    assert json.loads(json.dumps({"type": ErrorCode.AUTH})) == {"type": "auth"}
    assert "AUTH" not in FailureReason.__members__
    error = UrimError(ErrorCode.AUTH.value, "denied")
    assert error.type == ErrorCode.AUTH.value
    assert not error.retryable
    policy = RoutingPolicy((), on=(FailureReason.PROVIDER_UNAVAILABLE, "timeout"))
    assert policy.on == ("provider_unavailable", "timeout")


def test_ordered_entry_points_keep_canonical_wire_values() -> None:
    import json

    from urim import AcceptanceMode, OutcomeStatus, QuestionKind, RoutingPolicy, UrimClient

    assert UrimClient.__name__ == "UrimClient"
    assert RoutingPolicy.__name__ == "RoutingPolicy"
    assert type(RoutingPolicy.from_json({"targets": []})) is RoutingPolicy
    assert list(QuestionKind) == ["binary", "choice", "ordinal"]
    assert json.dumps([OutcomeStatus.ANSWERED, AcceptanceMode.STRICT]) == '["answered", "strict"]'


def test_capability_version_symbols_keep_public_wire_values() -> None:
    import json

    from urim import CapabilityProfileVersion, RequestAdapterRevision

    assert CapabilityProfileVersion.POC_1.value == "urim/poc-1"
    assert RequestAdapterRevision.REQUEST_1.value == "urim/request-1"
    assert json.dumps([CapabilityProfileVersion.POC_1, RequestAdapterRevision.REQUEST_1]) == (
        '["urim/poc-1", "urim/request-1"]'
    )


def test_ordinary_result_and_plan_names_keep_existing_types() -> None:
    from typing import TYPE_CHECKING, assert_type

    from urim import (
        DecisionResult,
        ExecutionPlan,
        FailureBranch,
        OrderedDefinition,
        OutcomeStatus,
        PlanStep,
        QuestionKind,
        QuestionOutcome,
        UrimClient,
        types,
    )

    assert (PlanStep.__name__, FailureBranch.__name__) == ("PlanStep", "FailureBranch")
    assert types.PlanStep.__module__ == "urim.types"

    if TYPE_CHECKING:

        async def check(client: UrimClient, definition: OrderedDefinition) -> None:
            plan: ExecutionPlan = client.explain(definition, {"text": "synthetic"})
            if plan.ok:
                step: PlanStep = plan.steps[0]
                assert_type(step.tier, str)
                assert_type(step.timeout_ms, float | None)
                if isinstance(step.on_failure, tuple):
                    assert_type(step.on_failure[0].steps[0], PlanStep)
            result: DecisionResult = await client.decide(definition, {"text": "synthetic"})
            if result.ok:
                outcome: QuestionOutcome = result.envelope.outcomes[0]
                if outcome.status == OutcomeStatus.ANSWERED.value and outcome.answer.kind == QuestionKind.ORDINAL.value:
                    assert_type(outcome.answer.native_value, float)


def test_canonical_question_types_check_application_choices() -> None:
    from enum import StrEnum
    from typing import TYPE_CHECKING, assert_type

    import pytest

    from urim import (
        BinaryCriteria,
        BinaryQuestion,
        ChoiceQuestion,
        DecisionResult,
        OrdinalQuestion,
        Question,
        QuestionOption,
        UrimError,
        define_decision,
        json_schema_adapter,
        read_answer,
    )

    class Queue(StrEnum):
        BILLING = "billing"
        HUMAN = "human"

    class Level(StrEnum):
        LOW = "low"
        HIGH = "high"

    binary = BinaryQuestion(
        id="flag",
        instructions="Review?",
        criteria=BinaryCriteria(yes="Review", no="Routine"),
    )
    choice = ChoiceQuestion(
        id="team",
        instructions="Choose.",
        options=(
            QuestionOption(Queue.BILLING, "Payment"),
            QuestionOption(Queue.HUMAN, "Review"),
        ),
    )
    ordinal = OrdinalQuestion(
        id="severity",
        instructions="Rate.",
        levels=(
            QuestionOption(Level.LOW, "Can wait"),
            QuestionOption(Level.HIGH, "Urgent"),
        ),
    )

    if TYPE_CHECKING:
        ChoiceQuestion(
            id="q",
            instructions="Choose.",
            levels=ordinal.levels,
        )  # type: ignore[call-arg]
        OrdinalQuestion(
            id="q",
            instructions="Rate.",
            options=choice.options,
        )  # type: ignore[call-arg]

        def check_result_types(result: DecisionResult) -> None:
            queue = read_answer(result, choice)
            if queue is not None:
                assert_type(queue.selected_option_id, Queue)
            level = read_answer(result, ordinal)
            if level is not None:
                assert_type(level.selected_option_id, Level | None)
                assert_type(level.native_value, float)

    questions: tuple[Question, ...] = (binary, choice, ordinal)
    definition = define_decision(
        contract="support.triage",
        tiers=[{"provider": "fake-systemone", "model": "jev-latest"}],
        input=json_schema_adapter({"type": "object"}, lambda _: []),
        questions=questions,
    )
    assert isinstance(definition.questions[1], ChoiceQuestion)
    assert definition.questions[1].options[0].id is Queue.BILLING
    with pytest.raises(UrimError, match="invalid option count"):
        define_decision(
            contract="support.triage",
            tiers=[{"provider": "fake-systemone", "model": "jev-latest"}],
            input=json_schema_adapter({"type": "object"}, lambda _: []),
            questions=[
                OrdinalQuestion(
                    id="bad",
                    instructions="Rate.",
                    levels=(),
                )
            ],
        )


def test_execution_lock_operations_and_envelope_reader_have_one_public_name() -> None:
    import urim

    for name in (
        "create_execution_lock",
        "serialize_execution_lock",
        "parse_execution_lock",
        "validate_execution_lock",
        "read_decision_envelope",
    ):
        assert getattr(urim, name).__name__ == name


def test_normalized_request_rehydrates_canonical_questions() -> None:
    from urim import ChoiceQuestion, DecisionRequest, QuestionOption
    from urim.boundary import from_json, to_json

    data = {
        "family": "systemone",
        "model": "jev",
        "state": {},
        "questions": [
            {
                "kind": "choice",
                "id": "team",
                "instructions": "Choose the team.",
                "options": [{"id": "billing", "description": "Payments"}, {"id": "fraud", "description": "Fraud"}],
            },
        ],
        "acceptance": "strict",
        "captureRaw": False,
    }
    restored = from_json(DecisionRequest, data)
    assert isinstance(restored.questions[0], ChoiceQuestion)
    assert isinstance(restored.questions[0].options[0], QuestionOption)
    assert to_json(restored) == data


def test_package_exposes_one_question_authoring_path() -> None:
    from importlib.util import find_spec

    assert find_spec("urim.legacy") is None


def test_one_public_question_family() -> None:
    import urim

    assert all(cls.__name__ in urim.__all__ for cls in (urim.BinaryQuestion, urim.ChoiceQuestion, urim.OrdinalQuestion))


def test_policy_client_and_compilation_have_direct_public_names() -> None:
    import urim

    for name in (
        "create_policy_client",
        "define_resolved_decision",
        "compile_request",
        "decode_decision_reply",
        "build_decision_result",
        "emit_execution",
        "evaluate_quality",
        "PolicyClient",
        "ResolvedDefinition",
        "DecisionRequest",
        "CompiledRequest",
        "PolicyBoundRegistration",
        "DecisionAdapter",
    ):
        assert getattr(urim, name).__name__ == name
