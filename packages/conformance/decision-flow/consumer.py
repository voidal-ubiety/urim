"""An installed consumer of the proposed DecisionFlow API with scripted provider transport."""

import asyncio
import base64
import hashlib
import json
import sys
import time
from collections.abc import Callable, Iterable
from dataclasses import dataclass, replace
from enum import StrEnum
from pathlib import Path
from typing import Any, Literal, TypedDict, TypeVar, assert_type, cast

import httpx
from urim import (
    CapabilityProfile,
    CapabilityProfileVersion,
    CapabilitySupport,
    ChoiceQuestion,
    ClientMode,
    CompactTier,
    ErrorCode,
    FailureReason,
    FlowBranch,
    HookIds,
    Issue,
    NativeCamp,
    Provider,
    QuestionKind,
    QuestionOption,
    RequestAdapterRevision,
    RoutingFallback,
    RoutingPolicy,
    RoutingRule,
    RoutingSelection,
    RoutingTarget,
    SettledDecision,
    DecisionTiming,
    UrimClient,
    UrimError,
    UrimRegistration,
    create_execution_lock,
    define_decision,
    define_decision_flow,
    json_schema_adapter,
    parse_execution_lock,
    read_answer,
    serialize_execution_lock,
)


class TicketKind(StrEnum):
    PAYMENT = "payment"
    REFUND = "refund"
    OTHER = "other"


class CardStatus(StrEnum):
    REPORTED_STOLEN = "reported_stolen"
    NO_REPORT = "no_report"


class Destination(StrEnum):
    ORIGINAL = "original"
    CHANGED = "changed"
    UNSPECIFIED = "unspecified"
    STORE_CREDIT = "store_credit"


OriginalDestination = Literal[Destination.ORIGINAL, Destination.CHANGED, Destination.UNSPECIFIED]


class Disposition(StrEnum):
    BILLING = "billing"
    FRAUD = "fraud"
    MANUAL_REVIEW = "manual_review"
    GENERAL_SUPPORT = "general_support"


fixture = json.loads(Path(__file__).with_name("refund.json").read_text())
question_ids = ("ticket_kind", "card_status", "refund_destination")
_Answer = TypeVar("_Answer", bound=StrEnum)


def question(question_id: str, choices: Iterable[_Answer]) -> ChoiceQuestion[_Answer]:
    spec = fixture["questions"][question_id]
    return ChoiceQuestion(
        id=question_id,
        instructions=spec["instructions"],
        options=tuple(QuestionOption(option_id, spec["options"][option_id]) for option_id in choices),
    )


kind = question("ticket_kind", TicketKind)
card = question("card_status", CardStatus)
destination: ChoiceQuestion[OriginalDestination] = question(
    "refund_destination",
    (Destination.ORIGINAL, Destination.CHANGED, Destination.UNSPECIFIED),
)
destination_cases: dict[OriginalDestination, Disposition] = {
    Destination.ORIGINAL: Disposition.BILLING,
    Destination.CHANGED: Disposition.MANUAL_REVIEW,
    Destination.UNSPECIFIED: Disposition.MANUAL_REVIEW,
}
destination_branch = FlowBranch[OriginalDestination, Disposition](question=destination, cases=destination_cases)


def start_with(
    shared: FlowBranch[_Answer, Disposition],
) -> FlowBranch[TicketKind, Disposition]:
    card_branch = FlowBranch[CardStatus, Disposition](
        question=card,
        cases={
            CardStatus.REPORTED_STOLEN: Disposition.FRAUD,
            CardStatus.NO_REPORT: shared,
        },
    )
    return FlowBranch[TicketKind, Disposition](
        question=kind,
        cases={
            TicketKind.PAYMENT: card_branch,
            TicketKind.REFUND: shared,
            TicketKind.OTHER: Disposition.GENERAL_SUPPORT,
        },
    )


start = start_with(destination_branch)

input_schema = json_schema_adapter(
    {
        "type": "object",
        "required": ["text"],
        "properties": {"text": {"type": "string"}},
    },
    lambda value: (
        []
        if isinstance(value, dict) and isinstance(value.get("text"), str)
        else [Issue("text", "Expected ticket text")]
    ),
)
tiers: tuple[CompactTier, ...] = (
    {"provider": Provider.TYPESAFE, "model": fixture["targets"]["jev"]["model"]},
    {"provider": Provider.OPENAI, "model": fixture["targets"]["openai"]["model"]},
)


def define_flow(
    root: FlowBranch[TicketKind, Disposition] | FlowBranch[OriginalDestination, Disposition],
) -> None:
    define_decision_flow(
        contract=fixture["contract"],
        input=input_schema,
        tiers=tiers,
        start=root,
    )


flow = define_decision_flow(
    contract=fixture["contract"],
    input=input_schema,
    tiers=tiers,
    start=start,
)
ordinary = define_decision(
    contract="support.ticket-kind",
    input=input_schema,
    tiers=(
        {"provider": Provider.TYPESAFE, "model": fixture["targets"]["jev"]["model"]},
        {"provider": Provider.OPENAI, "model": fixture["targets"]["openai"]["model"]},
    ),
    questions=(kind,),
)


def target(
    provider: Provider, family: NativeCamp, selector: str, max_questions: int, native_confidence: bool | None = None
) -> RoutingTarget:
    model = fixture["targets"][selector]["model"]
    endpoint = fixture["targets"][selector]["endpoint"]
    return RoutingTarget(
        tier_id=f"{provider}/{model}@flow-demo",
        endpoint=endpoint,
        capability=CapabilityProfile(
            id=f"demo-{provider}",
            revision="1",
            profile=CapabilityProfileVersion.POC_1.value,
            adapter_revision=RequestAdapterRevision.REQUEST_1.value,
            provider=provider,
            family=family.value,
            model=model,
            endpoint=endpoint,
            api_version=None,
            feature_headers={},
            support=CapabilitySupport.SUPPORTED.value,
            question_kinds=(QuestionKind.CHOICE.value,),
            max_questions=max_questions,
            max_choice_options=4,
            max_ordinal_levels=None,
            sources=("https://example.invalid/offline-flow-fixture",),
            **({} if native_confidence is None else {"native_choice_confidence": native_confidence}),
        ),
    )


refund_path = (
    ("ticket_kind", TicketKind.REFUND),
    ("refund_destination", Destination.CHANGED),
)
payment_path = (
    ("ticket_kind", TicketKind.PAYMENT),
    ("card_status", CardStatus.NO_REPORT),
    ("refund_destination", Destination.ORIGINAL),
)


@dataclass
class FixtureClock:
    elapsed: int = 0

    def now(self) -> float:
        return 1_750_000_000_000 + self.elapsed


@dataclass(frozen=True)
class Case:
    name: str
    status: int
    sends: tuple[Provider, ...]
    verdict: Disposition | None = None
    path: tuple[tuple[str, str], ...] = ()
    initial: str = TicketKind.REFUND
    card_selected: str = CardStatus.NO_REPORT
    selected: str | Callable[[], str] = Destination.CHANGED
    primary_limit: int = 3
    backup_limit: int = 3
    target: Provider = Provider.TYPESAFE
    evidence: bool = False
    allow_skip: bool = True
    malformed: str | None = None
    backup_status: int = 200
    sole_jev: bool = False
    prefer_jev: bool = False


rows = (
    Case(
        "refund, changed",
        200,
        (Provider.TYPESAFE,),
        Disposition.MANUAL_REVIEW,
        refund_path,
    ),
    Case(
        "payment reaches shared node",
        200,
        (Provider.TYPESAFE,),
        Disposition.BILLING,
        payment_path,
        initial=TicketKind.PAYMENT,
        selected=Destination.ORIGINAL,
    ),
    Case(
        "whole group on 503",
        503,
        (Provider.TYPESAFE, Provider.OPENAI),
        Disposition.MANUAL_REVIEW,
        refund_path,
    ),
    Case("terminal 401", 401, (Provider.TYPESAFE,)),
    Case(
        "skip incapable primary",
        200,
        (Provider.OPENAI,),
        Disposition.MANUAL_REVIEW,
        refund_path,
        primary_limit=2,
    ),
    Case("no capable target", 200, (), primary_limit=2, backup_limit=2),
    Case("unrecognized destination", 200, (Provider.TYPESAFE,), selected="unrecognized"),
)


def transport(
    row: Case,
    ids: tuple[str, ...],
    sends: list[Provider],
    observe: Callable[[bool, bytes], None] = lambda *_: None,
    ticket: object = fixture["ticket"],
) -> httpx.MockTransport:
    chosen = {
        "ticket_kind": row.initial,
        "card_status": row.card_selected,
        "refund_destination": row.selected,
    }

    async def send(request: httpx.Request) -> httpx.Response:
        primary = str(request.url) == fixture["targets"]["jev"]["endpoint"]
        assert primary or str(request.url) == fixture["targets"]["openai"]["endpoint"]
        sends.append(Provider.TYPESAFE if primary else Provider.OPENAI)
        observe(primary, request.content)
        payload = json.loads(request.content)
        actual_ids = tuple(payload["questions"]) if primary else tuple(q["name"] for q in payload["questions"])
        assert actual_ids == ids
        assert (payload["state"] if primary else payload["input"][0]["content"][0]["data"]) == ticket
        status = row.status if primary else row.backup_status
        if status == 401:
            return httpx.Response(status, json={})

        def answer(question_id: str) -> dict[str, object]:
            choice = (
                Destination.ORIGINAL if status == 503 and question_id == "refund_destination" else chosen[question_id]
            )
            if callable(choice):
                choice = choice()
            wire_question = (
                payload["questions"][question_id]
                if primary
                else next(question for question in payload["questions"] if question["name"] == question_id)
            )
            options: list[str] = (
                list(wire_question["criteria"]) if primary else [option["value"] for option in wire_question["choices"]]
            )
            probabilities = [
                {
                    "value": value,
                    "probability": 0.8 if value == choice else 0.2 / (len(options) - 1),
                }
                for value in options
            ]
            fields: dict[str, object] = {"type": QuestionKind.CHOICE.value, "choice": choice}
            if row.malformed != "missing_confidence" or question_id != "refund_destination":
                fields["confidence"] = 0.8
            if primary:
                return {
                    **fields,
                    "probabilities": {p["value"]: p["probability"] for p in probabilities},
                }
            return {
                **fields,
                "name": question_id,
                "probabilities": probabilities,
            }

        names = tuple(
            name for name in ids if name != "refund_destination" or status != 200 or row.malformed != "missing_answer"
        )
        named = [answer(name) for name in names]
        if not primary and row.malformed == "repeated_answer":
            named.append(named[-1])
        if not primary and row.malformed == "misbound_answer":
            named[-1]["name"] = "other_question"
        return httpx.Response(
            status,
            json={
                "model": "jev-1.14.0" if primary else fixture["targets"]["openai"]["model"],
                "answers": dict(zip(names, named, strict=True)) if primary else named,
                "usage": {"input_tokens": 8, "output_tokens": 0},
            },
        )

    return httpx.MockTransport(send)


class LockTestOptions(TypedDict, total=False):
    mode: Literal["dev", "prod"]
    hook_ids: HookIds
    registrations: tuple[UrimRegistration, ...]
    on_settled: Callable[[SettledDecision], None]


def client_for(
    row: Case,
    http: httpx.AsyncClient,
    now: Callable[[], float] | None = None,
    *,
    lock_options: LockTestOptions | None = None,
) -> UrimClient:
    jev = target(
        Provider.TYPESAFE,
        NativeCamp.SYSTEMONE,
        "jev",
        row.primary_limit,
        False if row.evidence else None,
    )
    backup = target(
        Provider.OPENAI,
        NativeCamp.DECISIONS,
        "openai",
        row.backup_limit,
        True if row.evidence else None,
    )
    targets = (jev,) if row.sole_jev else (jev, backup)
    if row.evidence or row.prefer_jev:
        routing = RoutingPolicy(
            targets=targets,
            skip_unsupported=row.allow_skip,
            selection=RoutingSelection(
                rules=()
                if row.target is Provider.OPENAI
                else (
                    RoutingRule(
                        id="prefer_jev",
                        field="load",
                        at_least=1,
                        tier_id=jev.tier_id,
                    ),
                ),
                otherwise=backup.tier_id,
                on_failure=(),
            ),
        )
    elif row.primary_limit < 3:
        routing = RoutingPolicy(
            targets=targets,
            skip_unsupported=row.allow_skip,
            on=(FailureReason.PROVIDER_UNAVAILABLE.value,),
        )
    else:
        routing = RoutingPolicy(
            targets=targets,
            skip_unsupported=row.allow_skip,
            selection=RoutingSelection(
                rules=(),
                otherwise=backup.tier_id if row.target is Provider.OPENAI else jev.tier_id,
                on_failure=(
                    RoutingFallback(
                        reason=FailureReason.PROVIDER_UNAVAILABLE.value,
                        tier_id=backup.tier_id,
                    ),
                ),
            ),
        )
    return UrimClient(
        routing=routing,
        credentials={Provider.TYPESAFE: "offline", Provider.OPENAI: "offline"},
        http=http,
        now=now or (lambda: time.time() * 1000),
        **({} if lock_options is None else lock_options),
    )


def invalid_declarations() -> None:
    try:
        define_flow(
            FlowBranch[OriginalDestination, Disposition](
                question=destination,
                cases={Destination.ORIGINAL: Disposition.BILLING},
            )
        )
    except UrimError as error:
        assert error.type == ErrorCode.INVALID_DEFINITION.value
    else:
        raise AssertionError("missing option branch was accepted")

    # Simulate a graph assembled dynamically outside the typed constructor.
    cyclic: FlowBranch[TicketKind, Disposition] = object.__new__(FlowBranch)
    object.__setattr__(cyclic, "question", kind)
    object.__setattr__(
        cyclic,
        "cases",
        {
            TicketKind.PAYMENT: cyclic,
            TicketKind.REFUND: destination_branch,
            TicketKind.OTHER: Disposition.GENERAL_SUPPORT,
        },
    )
    try:
        define_flow(cyclic)
    except UrimError as error:
        assert error.type == ErrorCode.INVALID_DEFINITION.value
    else:
        raise AssertionError("cyclic declaration was accepted")


async def option_change() -> None:
    store_credit = Destination.STORE_CREDIT
    edited: ChoiceQuestion[Destination] = ChoiceQuestion(
        id=destination.id,
        instructions=destination.instructions,
        options=(
            *destination.options,
            QuestionOption(store_credit, "Explicitly to store credit."),
        ),
    )
    updated_cases: dict[Destination, Disposition] = {option: verdict for option, verdict in destination_cases.items()}
    updated_cases[store_credit] = Disposition.MANUAL_REVIEW
    updated_branch = FlowBranch[Destination, Disposition](question=edited, cases=updated_cases)
    updated = define_decision_flow(
        contract=fixture["contract"],
        input=input_schema,
        tiers=tiers,
        start=start_with(updated_branch),
    )
    ticket = {"text": "Please refund this invoice as store credit."}
    for target in (Provider.TYPESAFE, Provider.OPENAI):
        if any(arg.startswith("--target=") for arg in sys.argv) and f"--target={target}" not in sys.argv:
            continue
        sends: list[Provider] = []
        options: list[list[str]] = []
        hashes: list[str] = []

        def observe(
            primary: bool,
            body: bytes,
            request_hashes: list[str] = hashes,
            option_requests: list[list[str]] = options,
        ) -> None:
            request = json.loads(body)
            request_hashes.append(hashlib.sha256(body).hexdigest())
            option_requests.append(
                list(request["questions"]["refund_destination"]["criteria"])
                if primary
                else [option["value"] for option in request["questions"][2]["choices"]]
            )

        def selected(option_requests: list[list[str]] = options) -> str:
            return Destination.CHANGED if len(option_requests) == 3 else store_credit

        row = Case(
            target,
            200,
            (),
            selected=selected,
            target=target,
        )
        async with httpx.AsyncClient(transport=transport(row, question_ids, sends, observe, ticket)) as http:
            client = client_for(row, http)
            success = await client.decide(updated, ticket)
            rejected = await client.decide(flow, ticket)
            recovered = await client.decide(flow, ticket)
            repeated = await client.decide(updated, ticket)
        original = ["original", "changed", "unspecified"]
        extended = [*original, store_credit]
        assert options == [extended, original, original, extended]
        assert sends == [target, target, target, target]
        extended_hash, original_hash = (
            (
                "d968eece55fe2e652cf1ad9d8e946b7c434869b9183d113860b61f9b4f50428a",
                "6d30f148f851883d4f35cf8f038ab6267c00cd6aa4bdd5eaf5bfbdc6af3d2e23",
            )
            if target is Provider.TYPESAFE
            else (
                "c7aac0825fbc4c9c2b96898d08bcf9535038fb69a9f9c63896a9cf9768491349",
                "a93d5f0d2d180ead968497de95339b7f551c49110afec27555a7734bce23fdb5",
            )
        )
        assert hashes == [extended_hash, original_hash, original_hash, extended_hash]
        assert success.ok and recovered.ok and repeated.ok
        assert not rejected.ok and rejected.error.type == ErrorCode.NONCONFORMANT_RESPONSE.value
        assert success.disposition is Disposition.MANUAL_REVIEW
        assert recovered.disposition is Disposition.MANUAL_REVIEW
        assert repeated.disposition is Disposition.MANUAL_REVIEW
        step = success.path[-1]
        assert (step.question_id, step.selected_option_id) == ("refund_destination", store_credit)
        assert recovered.path[-1].selected_option_id == Destination.CHANGED
        assert repeated.path[-1].selected_option_id == store_credit
        print(f"{target}: extended→original reject→original accept→extended; one send each")


async def evidence_checks() -> None:
    required = define_decision_flow(
        contract=fixture["contract"],
        input=input_schema,
        tiers=tiers,
        start=start,
        required_native_confidence=(destination.id,),
    )
    context = {"load": 1}
    for name, needs_confidence, allow_skip, malformed, expected in (
        ("label only", False, True, None, [Provider.TYPESAFE]),
        ("required, skip", True, True, None, [Provider.OPENAI]),
        ("required, stop", True, False, None, []),
        (
            "required confidence absent in reply",
            True,
            True,
            "missing_confidence",
            [Provider.OPENAI],
        ),
    ):
        row = Case(
            name,
            200,
            (),
            evidence=True,
            allow_skip=allow_skip,
            malformed=malformed,
        )
        sends: list[Provider] = []
        definition = required if needs_confidence else flow
        async with httpx.AsyncClient(transport=transport(row, question_ids, sends)) as http:
            client = client_for(row, http)
            plan = client.explain(definition, fixture["ticket"], routing_context=context)
            assert not sends
            result = await client.decide(definition, fixture["ticket"], routing_context=context)
        print(f"{name}: {','.join(sends) or 'zero sends'}")
        assert sends == expected, name
        if malformed:
            assert not result.ok and result.error.type == ErrorCode.NONCONFORMANT_RESPONSE.value
        elif not expected:
            assert not plan.ok and not result.ok
            assert "native confidence" in plan.error.message and "refund_destination" in plan.error.message
            assert result.error.type == ErrorCode.INVALID_DEFINITION.value
        else:
            assert plan.ok and result.ok
            assert result.disposition is Disposition.MANUAL_REVIEW
            if needs_confidence:
                assert hasattr(plan.routing, "skipped")
                assert [skip.tier_id for skip in plan.routing.skipped] == ["typesafe/jev-latest@flow-demo"]
                answer = getattr(result.envelope.outcomes[-1], "answer", None)
                assert answer is not None and answer.confidence.native_value == 0.8


async def fallback_checks() -> None:
    received: list[bytes] = []
    for target in (Provider.OPENAI, Provider.TYPESAFE):
        clock = FixtureClock()
        sends: list[Provider] = []

        def observe(primary: bool, body: bytes, attempt_clock: FixtureClock = clock) -> None:
            if primary:
                attempt_clock.elapsed = 40
            else:
                received.append(body)

        row = Case(target, 503, (), target=target)
        async with httpx.AsyncClient(transport=transport(row, question_ids, sends, observe)) as http:
            result = await client_for(row, http, clock.now).decide(
                flow,
                fixture["ticket"],
                deadline_ms=100,
            )
        assert result.ok and result.disposition is Disposition.MANUAL_REVIEW
        assert result.envelope.tier.provider == Provider.OPENAI
        assert sends == ([Provider.OPENAI] if target is Provider.OPENAI else [Provider.TYPESAFE, Provider.OPENAI])
        timing = result.attempts[-1].timing
        assert isinstance(timing, DecisionTiming) and timing.effective_timeout_ms == (
            100 if target is Provider.OPENAI else 60
        )
    assert received[0] == received[1]
    assert hashlib.sha256(received[0]).hexdigest() == "1333523eb2efa463be06cc4f64dda9d25498d3f95d7834b869cef4f48ca53a89"
    print("direct OpenAI 1, Jev→OpenAI 2, identical OpenAI bytes, remaining 60 ms")

    for name, status, target, malformed, advance_ms, expected, error in (
        (
            "no splicing after 503",
            503,
            Provider.TYPESAFE,
            "missing_answer",
            40,
            2,
            ErrorCode.NONCONFORMANT_RESPONSE,
        ),
        (
            "repeated named answer",
            200,
            Provider.OPENAI,
            "repeated_answer",
            0,
            1,
            ErrorCode.NONCONFORMANT_RESPONSE,
        ),
        (
            "misbound named answer",
            200,
            Provider.OPENAI,
            "misbound_answer",
            0,
            1,
            ErrorCode.NONCONFORMANT_RESPONSE,
        ),
        ("deadline exhausted", 503, Provider.TYPESAFE, None, 100, 1, ErrorCode.TIMEOUT),
        ("terminal auth", 401, Provider.TYPESAFE, None, 0, 1, ErrorCode.AUTH),
    ):
        sends = []
        clock = FixtureClock()

        def advance(primary: bool, _: bytes, attempt_clock: FixtureClock = clock, delta: int = advance_ms) -> None:
            if primary:
                attempt_clock.elapsed = delta

        row = Case(name, status, (), target=target, malformed=malformed)
        async with httpx.AsyncClient(transport=transport(row, question_ids, sends, advance)) as http:
            result = await client_for(row, http, clock.now).decide(
                flow,
                fixture["ticket"],
                deadline_ms=100,
            )
        assert len(sends) == expected, name
        assert not result.ok and result.error.type == error.value, name
        assert result.envelope is None, name


async def identity_check() -> None:
    edited = FlowBranch[OriginalDestination, Disposition](
        question=destination,
        cases={
            Destination.ORIGINAL: Disposition.GENERAL_SUPPORT,
            Destination.CHANGED: Disposition.MANUAL_REVIEW,
            Destination.UNSPECIFIED: Disposition.MANUAL_REVIEW,
        },
    )
    changed_disposition = define_decision_flow(
        contract=fixture["contract"],
        input=input_schema,
        tiers=tiers,
        start=start_with(edited),
    )
    sends: list[Provider] = []
    bodies: list[bytes] = []
    row = Case("terminal identity", 200, (), selected=Destination.ORIGINAL)
    clock = FixtureClock()
    hook_ids = HookIds(
        input="refund-input-fixture",
        transport="refund-transport-fixture",
        clock="refund-clock-fixture",
        on_settled="refund-settlement-fixture",
    )
    async with httpx.AsyncClient(
        transport=transport(row, question_ids, sends, lambda _, body: bodies.append(body))
    ) as http:
        client = client_for(row, http, clock.now, lock_options={"hook_ids": hook_ids, "on_settled": lambda _: None})
        try:
            client.emit(cast(Any, flow))
        except UrimError as error:
            assert error.type == ErrorCode.LOCK_VIOLATION.value
        else:
            raise AssertionError("flow was allowed to emit an ordinary lock")
        assert not sends
        original = await client.decide(flow, fixture["ticket"])
        edited_result = await client.decide(changed_disposition, fixture["ticket"])
        serialized = serialize_execution_lock(create_execution_lock(client.emit(flow._definition)))
        assert (
            serialize_execution_lock(create_execution_lock(client.emit(changed_disposition._definition))) == serialized
        )

    assert original.ok and original.disposition is Disposition.BILLING
    assert edited_result.ok and edited_result.disposition is Disposition.GENERAL_SUPPORT
    assert sends == [Provider.TYPESAFE, Provider.TYPESAFE]
    assert bodies[0] == bodies[1]
    lock = parse_execution_lock(json.loads(serialized))
    assert lock.ok
    assert serialize_execution_lock(lock.value) == serialized

    observations = []
    for name, candidate in (("edited", changed_disposition), ("unchanged", flow)):
        production_sends: list[Provider] = []
        production_bodies: list[bytes] = []
        settled: list[SettledDecision] = []

        def capture(_: bool, body: bytes, captured: list[bytes] = production_bodies) -> None:
            captured.append(body)

        async with httpx.AsyncClient(transport=transport(row, question_ids, production_sends, capture)) as http:
            prod = client_for(
                row,
                http,
                clock.now,
                lock_options={
                    "mode": ClientMode.PROD.value,
                    "hook_ids": hook_ids,
                    "registrations": (UrimRegistration(candidate._definition, lock.value),),
                    "on_settled": settled.append,
                },
            )
            plan = prod.explain(candidate, fixture["ticket"])
            result = await prod.decide(candidate, fixture["ticket"])
            await prod.flush()
            assert [event.result.ok for event in settled] == [result.ok]
            if not result.ok:
                assert settled[0].result == result
            flow_sends = len(production_sends)
            flow_wire = production_bodies[0] if production_bodies else None

            ordinary_result = await prod.decide(candidate._definition, fixture["ticket"])
            assert ordinary_result.ok
            assert len(production_sends) - flow_sends == 1
            assert production_bodies[-1] == bodies[0]
            observations.append((name, flow_sends, flow_wire, plan, result))

    lock_hash = hashlib.sha256(serialized.encode()).hexdigest()
    wire_hash = hashlib.sha256(bodies[0]).hexdigest()
    print(f"identity dev billing→general_support, 1/1 sends, identical wire {wire_hash}, ordinary lock {lock_hash}")
    for name, flow_sends, flow_wire, _plan, result in observations:
        outcome = result.disposition if result.ok else result.error.type
        print(
            f"{name}: prod flow {flow_sends} sends, {outcome}, ordinary prod 1 send"
            + (f" (same wire: {flow_wire == bodies[0]})" if flow_wire is not None else "")
        )
    for name, flow_sends, _, plan, result in observations:
        assert flow_sends == 0, f"{name} production flow dispatched with an ordinary lock"
        assert not plan.ok and plan.error.type == ErrorCode.LOCK_VIOLATION.value
        assert not result.ok and result.error.type == ErrorCode.LOCK_VIOLATION.value
        assert not result.attempts and result.envelope is None


async def oracle_replay(file: Path) -> None:
    raw = file.read_bytes()
    assert hashlib.sha256(raw).hexdigest() == "cfe4be1ba6fdf1b1d5101e9ce2924788211717bed112d5c6db16b2466d1821f9"
    oracle = json.loads(raw)
    changes: dict[str, dict[str, Any]] = {
        "unsupported_primary_skip": {"primary_limit": 2, "prefer_jev": True},
        "unsupported_none": {"primary_limit": 2, "sole_jev": True},
        "unsupported_skip_disabled": {
            "primary_limit": 2,
            "prefer_jev": True,
            "allow_skip": False,
        },
        "terminal_401": {"status": 401},
        "outage_full_replay": {"status": 503},
        "outage_incomplete_replacement": {"status": 503, "malformed": "missing_answer"},
        "outage_exhausted": {"status": 503, "backup_status": 503},
        "deadline_no_next_send": {"status": 503},
        "missing_reached_answer": {"malformed": "missing_answer"},
    }
    malformed_graphs: dict[str, dict[str, Any]] = {
        "wrong_domain_edge": {
            **{str(key): value for key, value in destination_cases.items()},
            CardStatus.REPORTED_STOLEN: Disposition.FRAUD,
        },
        "missing_edge": {Destination.ORIGINAL: Disposition.BILLING},
        "duplicate_question_id": {
            **{str(key): value for key, value in start.cases.items()},
            TicketKind.REFUND: FlowBranch(question=destination, cases=destination_cases),
        },
        "cyclic_graph": {str(key): value for key, value in start.cases.items()},
        "dependent_stage": {
            **{str(key): value for key, value in start.cases.items()},
            TicketKind.OTHER: lambda: destination_branch,
        },
    }
    error_mapping = {
        ErrorCode.AUTH.value: "terminal_auth",
        ErrorCode.TIMEOUT.value: "deadline_exhausted",
        ErrorCode.ALL_TIERS_FAILED.value: "outage_exhausted",
        ErrorCode.INVALID_DEFINITION.value: "preflight_unsupported",
    }
    records: list[dict[str, object]] = []
    for case in oracle["cases"]:
        case_id = case["id"]
        captures: list[dict[str, object]] = []
        record: dict[str, object] = {
            "id": case_id,
            "businessDisposition": None,
            "selectedPath": [],
            "wireAttemptCount": 0,
            "acceptedAttempt": None,
            "skippedTargets": [],
            "dispatchedGroups": captures,
            "liveSends": 0,
        }
        invalid = malformed_graphs.get(case_id)
        if invalid is not None:
            malformed: FlowBranch[Any, Disposition] = object.__new__(FlowBranch)
            is_destination = case_id in ("wrong_domain_edge", "missing_edge")
            object.__setattr__(malformed, "question", destination if is_destination else kind)
            object.__setattr__(malformed, "cases", invalid)
            if case_id == "cyclic_graph":
                invalid[TicketKind.OTHER] = malformed
            try:
                define_flow(malformed)
            except UrimError as exc:
                assert exc.type == ErrorCode.INVALID_DEFINITION.value, case_id
            else:
                raise AssertionError(f"invalid graph accepted for {case_id}")
            record["semanticFailure"] = "unpackable_dependency" if case_id == "dependent_stage" else "invalid_graph"
            records.append(record)
            continue

        scripted_replies = case["scriptedReplies"]
        scripted = scripted_replies.get("jev") or scripted_replies.get("openai") or [None, None, None]
        row = replace(
            Case(
                case_id,
                200,
                (),
                initial=scripted[0] or TicketKind.REFUND,
                card_selected=scripted[1] or CardStatus.NO_REPORT,
                selected=scripted[2] or Destination.CHANGED,
            ),
            **changes.get(case_id, {}),
        )
        clock = FixtureClock()
        sends: list[Provider] = []

        def observe(
            primary: bool,
            body: bytes,
            attempt_clock: FixtureClock = clock,
            current: Case = row,
            saved: list[dict[str, object]] = captures,
        ) -> None:
            if primary and current.status == 503:
                attempt_clock.elapsed = 100 if current.name == "deadline_no_next_send" else 40
            saved.append(
                {
                    "target": "jev" if primary else "openai",
                    "requestBase64": base64.b64encode(body).decode(),
                    "httpStatus": current.status if primary else current.backup_status,
                }
            )

        definition = (
            define_decision_flow(
                contract=fixture["contract"],
                input=input_schema,
                tiers=tiers[:1],
                start=start,
            )
            if row.sole_jev
            else flow
        )
        async with httpx.AsyncClient(transport=transport(row, question_ids, sends, observe)) as http:
            result = await client_for(row, http, clock.now).decide(
                definition,
                fixture["ticket"],
                deadline_ms=100,
                routing_context={"load": 1},
            )
        skipped = [skip.tier_id for skip in getattr(result.routing, "skipped", ())]
        skipped.extend(a.tier for a in result.attempts if a.outcome == "skipped_unsupported")
        record.update(
            wireAttemptCount=len(captures),
            skippedTargets=["jev" if tier.startswith("typesafe/") else "openai" for tier in skipped],
            nextBudgetMs=getattr(result.attempts[-1].timing, "effective_timeout_ms", None) if result.attempts else None,
        )
        if result.ok:
            accepted = "jev" if result.envelope.tier.provider == Provider.TYPESAFE else "openai"
            record.update(
                semanticFailure=None,
                businessDisposition=result.disposition,
                acceptedAttempt=next(
                    index for index, capture in enumerate(captures, 1) if capture["target"] == accepted
                ),
                selectedPath=[(step.question_id, step.selected_option_id) for step in result.path],
            )
        else:
            assert result.envelope is None, case_id
            error = result.error
            if error.type == ErrorCode.NONCONFORMANT_RESPONSE.value:
                record["semanticFailure"] = (
                    "incomplete_strict_group" if "not answered" in error.message else "invalid_answer_domain"
                )
            else:
                record["semanticFailure"] = error_mapping.get(error.type, error.type)
        records.append(record)

    print(json.dumps(records, separators=(",", ":")))


async def main() -> None:
    if "--oracle" in sys.argv:
        await oracle_replay(Path(sys.argv[sys.argv.index("--oracle") + 1]))
        return
    if "--identity" in sys.argv:
        await identity_check()
        return
    if "--fallback" in sys.argv:
        await fallback_checks()
        return
    if "--evidence" in sys.argv:
        await evidence_checks()
        return
    await option_change()
    if "--option-change" in sys.argv:
        return
    invalid_declarations()
    for row in rows:
        sends: list[Provider] = []
        async with httpx.AsyncClient(transport=transport(row, question_ids, sends)) as http:
            client = client_for(row, http)
            plan = client.explain(flow, fixture["ticket"])
            if row.sends:
                assert plan.ok and plan.packed_question_ids == question_ids, row.name
            assert not sends, row.name
            result = await client.decide(flow, fixture["ticket"])
        assert tuple(sends) == row.sends, row.name
        if row.verdict is None:
            assert not result.ok, row.name
            if row.status == 401:
                assert result.error.type == ErrorCode.AUTH.value, row.name
            continue
        assert result.ok, row.name
        assert_type(result.disposition, Disposition)
        assert result.disposition is row.verdict, row.name
        assert tuple((step.question_id, step.selected_option_id) for step in result.path) == row.path, row.name
        assert result.envelope.tier.provider == row.sends[-1], row.name
        assert len(result.envelope.outcomes) == len(question_ids), row.name
        if row.status == 503:
            assert tuple(a.outcome for a in result.attempts) == (
                FailureReason.PROVIDER_UNAVAILABLE.value,
                "ok",
            )

    sends = []
    async with httpx.AsyncClient(transport=transport(rows[0], (kind.id,), sends)) as http:
        result_once = await client_for(rows[0], http).decide(ordinary, fixture["ticket"])
    checked = read_answer(result_once, kind)
    assert checked is not None and checked.selected_option_id is TicketKind.REFUND
    assert sends == [Provider.TYPESAFE]
    print(f"DecisionFlow: {len(rows)} scripted cases and ordinary control passed")
    await evidence_checks()
    await fallback_checks()
    await identity_check()


if __name__ == "__main__":
    asyncio.run(main())
