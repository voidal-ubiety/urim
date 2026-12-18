"""Offline-first, single-target CLI comparison for authored decisions."""

from __future__ import annotations

import importlib.util
import json
import math
import re
import sys
from collections import Counter
from collections.abc import AsyncIterator, Callable, Iterable, Iterator, Mapping, Sequence
from contextlib import asynccontextmanager
from copy import deepcopy
from dataclasses import dataclass, replace
from itertools import chain, combinations
from pathlib import Path
from time import perf_counter
from typing import TYPE_CHECKING, Any, Literal, TypedDict

from .answer import checked_answer
from .boundary import eval_from_json, eval_to_json, to_json
from .canonical import sha256
from .cli_files import validate_outputs
from .cost import add_decimal, decimal
from .decision_definition import OrderedDefinition, ResolvedDefinition
from .decision_types import DecisionError, DecisionFailure, DecisionResult
from .errors import UrimError
from .eval_analysis import (
    action_grader,
    analyze_actions,
    dataset_comparison,
    group_trials,
    inspect_command,
    latency_summary,
    mistake_rules,
    option_ids,
)
from .eval_report import render_markdown
from .execution import DecisionAdapter
from .jsonfmt import stringify
from .ordered_client import UrimClient, bind_ordered_definition, default_ordered_adapters
from .question import Choice, Noul, Question
from .recorded_transport import BODYLESS_STATUSES, RecordedTransport, Recording
from .request import native_question_kind
from .routing import RoutingPolicy, RoutingSelection, RoutingTarget
from .types import Camp, _Absent
from .validation import is_count, is_json_value

if TYPE_CHECKING:
    import httpx

    from .cli import CliIo

EVAL_USAGE = (
    "  urim eval compare --decision <file> --cases <cases.jsonl> --out <report.jsonl> "
    "[--providers all|<providers-or-tier-ids>] [--recordings <native.jsonl> | --live] [--repeats <n>] [--details] "
    "[--markdown <report.md>] [--baseline <target>] [--action <question-id>] [--action-map <grader.json>] "
    "[--mistakes <rules.json>] [--revision <revision>]"
)

INSPECT_USAGE = "  urim eval inspect --report <report.jsonl> --case <caseId>"


@dataclass(frozen=True)
class Options:
    decision: str
    cases: str
    out: str
    markdown: str | None
    providers: str
    recordings: str | None
    live: bool
    repeats: int
    details: bool
    baseline: str | None
    action: str | None
    action_map: str | None
    mistakes: str | None
    revision: str | None


@dataclass(frozen=True)
class CompareCase:
    case_id: str
    input: object
    expected: dict[str, str] | None


def _options(args: Sequence[str]) -> Options:
    switches = {"--live", "--details"}
    values = {
        "--decision",
        "--cases",
        "--out",
        "--providers",
        "--recordings",
        "--repeats",
        "--markdown",
        "--baseline",
        "--action",
        "--action-map",
        "--mistakes",
        "--revision",
    }
    flags: dict[str, str] = {}
    options = iter(args)
    for flag in options:
        if flag in flags or (flag not in values and flag not in switches):
            raise ValueError("unknown or repeated option")
        value = "" if flag in switches else next(options, None)
        if value is None or (flag not in switches and (not value or value.startswith("--"))):
            raise ValueError("missing option value")
        flags[flag] = value

    decision, cases, out = (flags.get(flag) for flag in ("--decision", "--cases", "--out"))
    recordings, live = flags.get("--recordings"), "--live" in flags
    repeats = flags.get("--repeats", "1")
    if (
        not decision
        or not cases
        or not out
        or (live and recordings is not None)
        or re.fullmatch(r"[1-9][0-9]{0,15}", repeats) is None
        or int(repeats) > 2**53 - 1
    ):
        raise ValueError("expected decision, cases, output, positive repeats and at most one transport mode")
    action_map = flags.get("--action-map")
    markdown, mistakes = flags.get("--markdown"), flags.get("--mistakes")
    validate_outputs(out, (decision, cases, recordings, mistakes, action_map), markdown)

    return Options(
        decision,
        cases,
        out,
        markdown,
        flags.get("--providers", "all"),
        recordings,
        live,
        int(repeats),
        "--details" in flags,
        flags.get("--baseline"),
        flags.get("--action"),
        action_map,
        mistakes,
        flags.get("--revision"),
    )


def _jsonl(text: str, kind: str) -> Iterator[dict[str, Any]]:
    yield from _read_rows(text.split("\n"), kind)


def _read_rows(lines: Iterable[str], kind: str) -> Iterator[dict[str, Any]]:
    for line_no, line in enumerate(lines, 1):
        if not line.strip():
            continue
        try:
            row = json.loads(line)
        except ValueError:
            raise ValueError(f"{kind} line {line_no}: invalid JSON") from None
        if not isinstance(row, dict) or not is_json_value(row):
            raise ValueError(f"{kind} line {line_no}: expected a JSON object")
        yield eval_from_json(row)


def _cases(text: str, questions: Sequence[Question]) -> list[CompareCase]:
    labels = {q.id: (isinstance(q, Noul), option_ids(q)) for q in questions}
    cases = {}
    for row in _jsonl(text, "cases"):
        case_id, expected = row.get("case_id"), row.get("expected")
        if not isinstance(case_id, str) or not case_id.strip() or case_id in cases or "input" not in row:
            raise ValueError("each case needs a unique caseId and input")
        if expected is not None:
            invalid = f"case {case_id}: expected labels must use authored question and option IDs"
            if not isinstance(expected, dict) or not expected:
                raise ValueError(invalid)
            for question_id, label in expected.items():
                is_noul, allowed = labels.get(question_id, (False, ()))
                if is_noul and isinstance(label, bool):
                    expected[question_id] = "yes" if label else "no"
                elif not isinstance(label, str) or label not in allowed:
                    raise ValueError(invalid)
        cases[case_id] = CompareCase(case_id, row["input"], expected)
    return list(cases.values())


def _recordings(text: str) -> dict[tuple[str, str, int], Recording]:
    recordings = {}
    for row in _jsonl(text, "recordings"):
        elapsed = row.get("elapsed_ms")
        case_id, target, repeat, status = (row.get(key) for key in ("case_id", "target", "repeat", "status"))
        if (
            not isinstance(case_id, str)
            or not case_id.strip()
            or not isinstance(target, str)
            or not target.strip()
            or type(repeat) is not int
            or not 1 <= repeat <= 2**53 - 1
            or type(status) is not int
            or not 200 <= status <= 599
            or "body" not in row
            or (status in BODYLESS_STATUSES and row["body"] is not None)
            or (
                elapsed is not None and (type(elapsed) not in (int, float) or not math.isfinite(elapsed) or elapsed < 0)
            )
        ):
            raise ValueError("invalid native recording")
        key = case_id, target, repeat
        if key in recordings:
            raise ValueError("duplicate native recording")
        recordings[key] = Recording(status, row["body"], elapsed)
    return recordings


def _comparison_adapters(value: object) -> tuple[DecisionAdapter, ...]:
    if value is None:
        return default_ordered_adapters()
    if not isinstance(value, (list, tuple)) or any(
        not isinstance(getattr(adapter, "provider", None), str)
        or not adapter.provider
        or not callable(getattr(adapter, "send_compiled", None))
        for adapter in value
    ):
        raise ValueError("adapters must be a list or tuple of SDK adapters")
    return (*value, *default_ordered_adapters())


def _targets(
    decision: ResolvedDefinition, routing: RoutingPolicy, selection: str
) -> list[tuple[RoutingTarget, ResolvedDefinition]]:
    requested = [] if selection == "all" else [value.strip() for value in selection.split(",")]

    def matches(target: RoutingTarget, query: str) -> bool:
        return query == target.tier_id or (target.capability is not None and query == target.capability.provider)

    if any(not any(matches(target, query) for target in routing.targets) for query in requested):
        raise ValueError("unknown provider or tier ID")

    scoped = []
    for target in routing.targets:
        if requested and not any(matches(target, query) for query in requested):
            continue
        capability = target.capability
        if capability is None:
            raise ValueError(f"expected one declared tier for routing target {target.tier_id}")
        tiers = tuple(tier for tier in decision.tiers if tier.id == target.tier_id)
        if len(tiers) != 1 or not capability.provider or not capability.model:
            raise ValueError(f"expected one declared tier for routing target {target.tier_id}")
        scoped.append((target, replace(decision, tiers=tiers)))
    if not scoped:
        raise ValueError("no configured targets")
    return scoped


@dataclass(frozen=True)
class ObservedResponse:
    status_code: int
    headers: Mapping[str, str]
    aiter_bytes: Callable[[], AsyncIterator[bytes]]


@asynccontextmanager
async def comparison_http(live: bool) -> AsyncIterator[httpx.AsyncClient | None]:
    if not live:
        yield None
        return

    import httpx

    async with httpx.AsyncClient() as client:
        yield client


class TrialHttp:
    def __init__(self, pool: httpx.AsyncClient) -> None:
        self.pool = pool
        self.calls = 0
        self.elapsed_ms: float | None = None

    @asynccontextmanager
    async def stream(self, method: str, url: str, **kwargs: Any) -> AsyncIterator[Any]:
        client = self.pool
        # Trials can reuse a connection, but must never inherit response cookies.
        client.cookies.clear()
        self.calls += 1
        started = perf_counter()

        def complete() -> None:
            self.elapsed_ms = int((perf_counter() - started) * 1000 + 0.5)

        async with client.stream(method, url, **kwargs) as response:
            if response.status_code in BODYLESS_STATUSES:
                complete()
                yield response
                return

            async def consume() -> AsyncIterator[bytes]:
                async for chunk in response.aiter_bytes():
                    yield chunk
                complete()

            yield ObservedResponse(response.status_code, response.headers, consume)


class PriceReference(TypedDict):
    id: str
    as_of: str
    url: str


class RequestRates(TypedDict):
    currency: str | None
    price_table: PriceReference | None
    price_source: str | None
    per_call: float | None
    per_m_input_tokens: float | None
    per_m_output_tokens: float | None


class RequestCost(RequestRates):
    amount: str | None
    source: str | None
    reason: str | None


def _request_cost(
    policy: RoutingPolicy, tier_id: str, input_tokens: int | None, output_tokens: int | None
) -> RequestCost:
    budget = None if isinstance(policy.cost, _Absent) else policy.cost
    table = None if budget is None else budget.prices
    rate = None if table is None else table.entries.get(tier_id)
    per_call = None if rate is None or isinstance(rate.per_call, _Absent) else rate.per_call
    input_rate = None if rate is None or isinstance(rate.per_m_input_tokens, _Absent) else rate.per_m_input_tokens
    output_rate = None if rate is None or isinstance(rate.per_m_output_tokens, _Absent) else rate.per_m_output_tokens
    result: RequestRates = {
        "currency": rate.currency if rate is not None else None if budget is None else budget.currency,
        "price_table": None
        if table is None
        else {
            "id": table.id,
            "as_of": table.as_of,
            "url": table.url,
        },
        "price_source": None if rate is None or isinstance(rate.source, _Absent) else rate.source,
        "per_call": per_call,
        "per_m_input_tokens": input_rate,
        "per_m_output_tokens": output_rate,
    }
    amount, source, reason = None, None, None
    if rate is None:
        reason = "missing_price"
    elif per_call is not None:
        amount, source = decimal(per_call), "estimated_per_call"
    elif input_tokens is None or output_tokens is None:
        reason = "missing_usage"
    elif (input_tokens > 0 and input_rate is None) or (output_tokens > 0 and output_rate is None):
        reason = "missing_rate"
    else:
        estimate = (input_tokens * (input_rate or 0) + output_tokens * (output_rate or 0)) / 1_000_000
        if math.isfinite(estimate):
            amount, source = decimal(estimate), "estimated_from_usage"
        else:
            reason = "unrepresentable_cost"
    return {
        **result,
        "amount": amount,
        "source": source,
        "reason": reason,
    }


def _questions(
    decision: ResolvedDefinition, test: CompareCase, result: DecisionResult | None, family: Camp
) -> list[dict[str, Any]]:
    envelope = None if result is None else result.envelope
    outcomes = {} if envelope is None else {outcome.id: outcome for outcome in envelope.outcomes}
    questions = []
    for question in decision.questions:
        if isinstance(question, Noul):
            labels = [
                {"id": "yes", "description": None if question.criteria is None else question.criteria.yes},
                {"id": "no", "description": None if question.criteria is None else question.criteria.no},
            ]
        else:
            labels = to_json(question.options if isinstance(question, Choice) else question.levels)
        outcome = outcomes.get(question.id)
        checked = checked_answer(outcome, question) if result is not None and result.ok else None
        answer = outcome.answer if outcome is not None and outcome.status != "refused" else None
        selected = None if checked is None else checked.selected_option_id
        expected = None if test.expected is None else test.expected.get(question.id)
        questions.append(
            {
                "id": question.id,
                "text": question.instructions,
                "kind": question.kind,
                "native_kind": native_question_kind(family, question.kind),
                "labels": labels,
                "status": "missing" if outcome is None else outcome.status,
                "reason": None if outcome is None or outcome.status == "answered" else outcome.reason,
                "native_value": None if answer is None else answer.native_value,
                "selected": selected,
                "expected": expected,
                "match": None if expected is None or selected is None else expected == selected,
                "confidence": None if answer is None else eval_from_json(to_json(answer.confidence)),
                "distribution": None
                if answer is None
                else None
                if answer.distribution is None
                else [eval_from_json(entry) for entry in to_json(answer.distribution)],
            }
        )
    return questions


async def _trial(
    target: RoutingTarget,
    decision: ResolvedDefinition,
    policy: RoutingPolicy,
    mode: Literal["dev", "prod"],
    adapters: Sequence[DecisionAdapter],
    case: CompareCase,
    repeat: int,
    pool: httpx.AsyncClient | None,
    recording: Recording | None,
) -> dict[str, Any]:
    capability = target.capability
    assert capability is not None
    tier = target.tier_id
    live = pool is not None
    http = TrialHttp(pool) if pool is not None else RecordedTransport(recording)
    result: DecisionResult | None = None
    try:
        client = UrimClient(
            mode=mode,
            adapters=adapters,
            routing=replace(
                policy,
                targets=(target,),
                on=(),
                skip_unsupported=True,
                selection=RoutingSelection(
                    rules=(),
                    otherwise=tier,
                    on_failure=(),
                ),
            ),
            http=http,
            env=None if live else {},
            credentials=None if live else {capability.provider: "offline-replay"},
        )

        if not live and recording is None:
            plan = client.explain(decision, deepcopy(case.input))
            if not plan.ok or not plan.steps or plan.steps[0].action != "call":
                result = await client.decide(decision, deepcopy(case.input))
        else:
            result = await client.decide(decision, deepcopy(case.input))
    except UrimError as exc:
        result = DecisionFailure(False, None, DecisionError(exc.type, exc.message), ())

    questions = _questions(decision, case, result, capability.family)
    selected = {q["id"]: q["selected"] for q in questions if q["selected"] is not None}
    labeled = [q for q in questions if q["expected"] is not None]
    envelope = None if result is None else result.envelope
    input_tokens = None if envelope is None else envelope.usage.input_tokens
    output_tokens = None if envelope is None else envelope.usage.output_tokens
    attempts = (
        []
        if result is None
        else [
            {
                "tier": attempt.tier,
                "outcome": attempt.outcome,
                "adapter_entered": not isinstance(attempt.timing, _Absent) and attempt.timing.dispatch_started,
                "status": None
                if isinstance(attempt.error, _Absent) or isinstance(attempt.error.status, _Absent)
                else attempt.error.status,
            }
            for attempt in result.attempts
        ]
    )
    error = None if result is None else result.error
    status = "error"
    if result is None:
        status = "missing_recording"
    elif result.ok and selected:
        status = "answered"
    elif (
        not isinstance(result.routing, _Absent) and any(skip.tier_id == tier for skip in result.routing.skipped)
    ) or any(attempt["outcome"] in ("skipped_unsupported", "skipped_budget") for attempt in attempts):
        status = "skipped"
    elif (
        error is not None
        and error.type == "auth"
        and not http.calls
        and error.message.startswith("missing credential:")
    ):
        status = "missing_credentials"

    model = (
        {
            "requested": capability.model,
            "returned": None,
            "resolved": None,
        }
        if envelope is None
        else eval_from_json(to_json(envelope.model_identity))
    )
    return {
        "type": "trial",
        "case_id": case.case_id,
        "repeat": repeat,
        "target": tier,
        "provider": capability.provider,
        "model": model,
        "status": status,
        "expected": case.expected,
        "observed": selected or None,
        "match": all(q["match"] for q in labeled) if labeled and all(q["match"] is not None for q in labeled) else None,
        "complete": len(selected) == len(questions),
        "error": None
        if error is None
        else {
            "code": error.type,
            "status": None if isinstance(error.status, _Absent) else error.status,
        },
        "attempts": attempts,
        "questions": questions,
        "transport_calls": http.calls,
        "live_sends": http.calls if live else 0,
        "fallback": envelope is not None and envelope.fallback is not None,
        "request": None
        if not http.calls
        else {
            "model": model,
            "usage": {"input_tokens": input_tokens, "output_tokens": output_tokens},
            "cost": _request_cost(policy, tier, input_tokens, output_tokens),
            "timing": {
                "elapsed_ms": http.elapsed_ms,
                "source": None if http.elapsed_ms is None else "live_measured" if live else "recorded",
            },
        },
    }


def _ratio(part: int, whole: int) -> float | None:
    return part / whole if whole else None


def _summarize_target(
    target: RoutingTarget, own: Sequence[dict[str, Any]], cases: Sequence[CompareCase], repeats: int
) -> dict[str, Any]:
    capability = target.capability
    assert capability is not None
    by_case: dict[str, list[dict[str, Any]]] = {}
    for row in own:
        if row["complete"]:
            by_case.setdefault(row["case_id"], []).append(row)

    counts = Counter(row["status"] for row in own)
    labeled_comparable = sum(row["match"] is not None for row in own)
    exact_matches = sum(row["match"] is True for row in own)
    groups = (by_case.get(case.case_id, []) for case in cases)
    complete = [group for group in groups if len(group) == repeats]
    varied = [
        group[0]["case_id"] for group in complete if any(row["observed"] != group[0]["observed"] for row in group)
    ]
    revisions: dict[str | None, list[list[Any]]] = {}
    for row in own:
        revisions.setdefault(row["model"]["returned"], []).append([row["case_id"], row["repeat"]])
    return {
        "target": target.tier_id,
        "provider": capability.provider,
        "requested_model": capability.model,
        "returned_models": [
            {
                "id": id,
                "trials": len(keys),
                "keys": keys,
            }
            for id, keys in revisions.items()
        ],
        "distinct_selections": len({stringify(row["observed"]) for row in own if row["observed"] is not None}),
        "alias_drift": sum(id is not None for id in revisions) > 1,
        "unknown_version_trials": sum(row["model"]["resolved"] is None for row in own),
        "planned": len(own),
        "answered": counts["answered"],
        "error": counts["error"],
        "skipped": counts["skipped"],
        "missing_recording": counts["missing_recording"],
        "missing_credentials": counts["missing_credentials"],
        "coverage": _ratio(counts["answered"], len(own)),
        "labeled_planned": sum(row["expected"] is not None for row in own),
        "labeled_comparable": labeled_comparable,
        "exact_matches": exact_matches,
        "exact_match_rate": _ratio(exact_matches, labeled_comparable),
        "complete_repeat_cases": len(complete),
        "varied_repeat_cases": len(varied),
        "varied_cases": varied,
        "estimated_cost": _summarize_cost(own),
    }


def _summarize_cost(rows: Sequence[dict[str, Any]]) -> dict[str, Any]:
    totals: dict[str, str] = {}
    known = unknown = 0
    for row in rows:
        if row["request"] is None:
            continue
        cost = row["request"]["cost"]
        currency, amount = cost["currency"], cost["amount"]
        if currency is None or amount is None:
            unknown += 1
        else:
            known += 1
            totals[currency] = add_decimal(totals.get(currency, "0"), amount)
    return {
        "totals": [{"currency": currency, "amount": amount} for currency, amount in totals.items()],
        "known_requests": known,
        "unknown_requests": unknown,
    }


def _summarize_pair(left: str, right: str, by_target: Mapping[str, list[dict[str, Any]]]) -> dict[str, Any]:
    left_rows = by_target[left]
    right_rows = by_target[right]
    disagreement, excluded, agreed_wrong = [], [], []
    cases = set()
    comparable = labeled = agreed_correct = 0
    for a, b in zip(left_rows, right_rows, strict=True):
        if a["case_id"] != b["case_id"] or a["repeat"] != b["repeat"]:
            raise ValueError("comparison trials are out of order")
        key = [a["case_id"], a["repeat"]]
        if not a["complete"] or not b["complete"]:
            excluded.append(key)
            continue
        comparable += 1
        cases.add(a["case_id"])
        labeled += a["match"] is not None and b["match"] is not None
        if a["observed"] != b["observed"]:
            disagreement.append(key)
        elif a["match"] is False and b["match"] is False:
            agreed_wrong.append(key)
        elif a["match"] is True and b["match"] is True:
            agreed_correct += 1
    return {
        "left": left,
        "right": right,
        "scheduled_pairs": len(left_rows),
        "comparable_pairs": comparable,
        "agreements": comparable - len(disagreement),
        "disagreements": len(disagreement),
        "disagreement_rate": _ratio(len(disagreement), comparable),
        "labeled_comparable_pairs": labeled,
        "agreed_and_both_correct": agreed_correct,
        "agreed_and_both_wrong": len(agreed_wrong),
        "distinct_comparable_cases": len(cases),
        "disagreement_keys": disagreement,
        "excluded_keys": excluded,
        "agreed_wrong_keys": agreed_wrong,
    }


async def compare_providers(args: Sequence[str], io: CliIo) -> int:
    options = _options(args)
    spec = importlib.util.spec_from_file_location("_urim_eval_decision", Path(options.decision).resolve())
    if spec is None or spec.loader is None:
        raise ValueError("expected a Python decision file")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    sys.path.insert(0, str(Path(options.decision).resolve().parent))
    try:
        spec.loader.exec_module(module)
    except Exception:
        raise ValueError("could not load the authored decision module") from None
    finally:
        sys.path.pop(0)
    decision = getattr(module, "decision", None)
    if not isinstance(decision, OrderedDefinition):
        raise ValueError("decision module must export an ordered decision")
    routing = RoutingPolicy._from_data(getattr(module, "routing", None))
    configured_mode = getattr(module, "client_mode", "dev")
    if configured_mode not in ("dev", "prod"):
        raise ValueError("invalid client_mode")
    mode: Literal["dev", "prod"] = "prod" if configured_mode == "prod" else "dev"
    adapters = _comparison_adapters(getattr(module, "adapters", None))
    targets = _targets(bind_ordered_definition(decision, routing), routing, options.providers)
    decision_source = io.read_text(options.decision)
    cases_source = io.read_text(options.cases)
    recordings_source = "" if options.recordings is None else io.read_text(options.recordings)
    grader_source = None if options.action_map is None else io.read_text(options.action_map)
    mistake_source = "[]" if options.mistakes is None else io.read_text(options.mistakes)
    cases = _cases(cases_source, decision.questions)
    if not cases:
        raise ValueError("at least one case is required")
    recordings = _recordings(recordings_source)
    question = next((q for q in decision.questions if options.action is None or q.id == options.action), None)
    if question is None:
        raise ValueError("expected an authored action question")
    baseline = next(
        (target.tier_id for target, _ in targets if options.baseline is None or target.tier_id == options.baseline),
        None,
    )
    if baseline is None:
        raise ValueError("baseline must be a selected tier ID")
    grader = action_grader(grader_source, question)
    rules = mistake_rules(mistake_source, grader[1])

    listed = []
    for target, _ in targets:
        assert target.capability is not None
        listed.append(
            {
                "id": target.tier_id,
                "provider": target.capability.provider,
                "requested_model": target.capability.model,
            }
        )
    planned = len(cases) * len(targets) * options.repeats
    if planned > 2**53 - 1:
        raise ValueError("planned trial count exceeds the safe integer range")
    transport_mode = "live" if options.live else "replay"
    plan = {
        "type": "plan",
        "mode": transport_mode,
        "contract": decision.contract,
        "cases": len(cases),
        "repeats": options.repeats,
        "planned": planned,
        "evidence": {
            "revision": options.revision,
            "decision_sha256": sha256(decision_source),
            "cases_sha256": sha256(cases_source),
            "recordings_sha256": None if options.recordings is None else sha256(recordings_source),
            "mistakes_sha256": None if options.mistakes is None else sha256(mistake_source),
            "action_map_sha256": None if grader_source is None else sha256(grader_source),
        },
        "targets": listed,
    }
    io.out(
        f"{plan['mode']} | {planned} trials ({len(cases)} cases x {len(targets)} targets x {options.repeats} repeats)"
    )
    for entry in listed:
        io.out(f"  {entry['id']} | {entry['provider']} | {entry['requested_model']}")

    rows = []
    replay_started = perf_counter()
    async with comparison_http(options.live) as pool:
        for repeat in range(1, options.repeats + 1):
            for case in cases:
                for target, authored in targets:
                    recorded = recordings.get((case.case_id, target.tier_id, repeat))
                    rows.append(await _trial(target, authored, routing, mode, adapters, case, repeat, pool, recorded))
    replay_wall_ms = None if options.live else int((perf_counter() - replay_started) * 1000 + 0.5)
    counts = Counter(row["status"] for row in rows)
    by_target = group_trials([target.tier_id for target, _ in targets], rows)

    summaries = [
        {
            **_summarize_target(target, by_target[target.tier_id], cases, options.repeats),
            "latency": latency_summary(by_target[target.tier_id]),
        }
        for target, _ in targets
    ]
    pairs = [_summarize_pair(a["id"], b["id"], by_target) for a, b in combinations(listed, 2)]
    actions = analyze_actions(by_target, baseline, question.id, grader, rules)
    summary: dict[str, Any] = {
        "type": "summary",
        "planned": planned,
        "answered": counts["answered"],
        "error": counts["error"],
        "skipped": counts["skipped"],
        "missing_recording": counts["missing_recording"],
        "missing_credentials": counts["missing_credentials"],
        "fallbacks": sum(row["fallback"] for row in rows),
        "live_sends": sum(row["live_sends"] for row in rows),
        "estimated_cost": _summarize_cost(rows),
        "action": actions,
        "dataset": dataset_comparison(actions, summaries),
        "latency": latency_summary(rows),
        "targets": summaries,
        "pairs": pairs,
    }
    files: dict[str, Iterable[str]] = {}
    if options.markdown is not None:
        rendered = render_markdown(options.markdown, options.out, transport_mode, rows, summary, routing.targets)
        files.update({name: (text,) for name, text in rendered.items()})

    files[options.out] = (stringify(eval_to_json(row)) + "\n" for row in chain([plan], rows, [summary]))
    io.publish(files)
    for target_summary in summaries:
        returned = ", ".join(
            f"{model['id'] or 'unknown'} ({model['trials']})" for model in target_summary["returned_models"]
        )
        drift = " | alias drift" if target_summary["alias_drift"] else ""
        io.out(
            f"{target_summary['target']} | answered {target_summary['answered']}/{target_summary['planned']} "
            f"| exact {target_summary['exact_matches']}/{target_summary['labeled_comparable']} "
            f"| returned {returned} | unknown revision {target_summary['unknown_version_trials']}{drift}"
        )
    for pair in pairs:
        io.out(
            f"{pair['left']} vs {pair['right']} | disagree {pair['disagreements']}/{pair['comparable_pairs']} "
            f"comparable ({pair['scheduled_pairs']} scheduled)"
        )
    action = summary["action"]
    io.out(f"Action #{action['id']} | grade {action['grader']} | baseline {action['baseline']}")
    for target_summary in action["targets"]:
        io.out(
            f"  {target_summary['target']} | action matches {target_summary['matches']}/{target_summary['comparable']} "
            f"comparable of {target_summary['labeled']} labeled"
        )
    for comparison in action["comparisons"]:
        counts_text = ", ".join(f"{grade} {count}" for grade, count in comparison["counts"].items())
        io.out(f"  vs baseline {comparison['target']} | {counts_text}")
    for row in summary["dataset"]:
        estimate_text = row["estimate_per1000"] or "unknown"
        io.out(
            f"  {row['target']} | price coverage {row['priced_requests']}/{row['case_trials']} "
            f"| per 1,000 {estimate_text} {row['currency'] or ''}".rstrip()
        )
    io.out("Response time ms | completed bodies | median midpoint | p95 nearest rank")
    for population in summary["latency"]["populations"]:
        median = "unknown" if population["median_ms"] is None else stringify(population["median_ms"])
        p95 = "unknown" if population["p95_ms"] is None else stringify(population["p95_ms"])
        io.out(f"  {population['source']} full body ms | n={population['n']} | median {median} | p95 {p95}")
    if replay_wall_ms is not None:
        io.out(f"Local replay wall time: {replay_wall_ms} ms")
    if options.details:
        for case in cases:
            io.out(inspect_command(options.out, case.case_id))
        for result in action["targets"]:
            for repeat in result["repeats"]:
                io.out(f"  {result['target']} {repeat['case_id']} repeats {stringify(eval_to_json(repeat))}")
            for mistake in result["mistakes"]:
                io.out(f"  {result['target']} mistake {stringify(eval_to_json(mistake))}")
        for result in action["comparisons"]:
            for change in result["changes"]:
                io.out(f"  {result['target']} baseline diff {stringify(eval_to_json(change))}")
        for row in rows:
            model = row["model"]
            io.out(
                f"{row['case_id']} #{row['repeat']} | {row['target']} | {row['status']} "
                f"| {model['returned'] or 'unknown model'} | revision {model['resolved'] or 'unknown'}"
            )
            for question in row["questions"]:
                io.out(f"  {question['id']} {stringify(eval_to_json(question))}")
            if row["request"] is not None:
                io.out(f"  request {stringify(eval_to_json(row['request']))}")
    return 0


def inspect_evaluation(args: Sequence[str], io: CliIo) -> int:
    if len(args) != 4 or set(args[::2]) != {"--report", "--case"}:
        raise ValueError("expected --report and --case")
    flags = dict(zip(args[::2], args[1::2], strict=True))
    case_id = flags["--case"]

    invalid = "expected one complete comparison with a plan, its trials and a final summary"
    rows = _read_rows(io.read_lines(flags["--report"]), "report")
    plan = next(rows, None)
    if (
        plan is None
        or plan.get("type") != "plan"
        or plan.get("mode") not in ("live", "replay")
        or not isinstance(plan.get("evidence"), dict)
        or not is_count(plan.get("planned"))
    ):
        raise ValueError(invalid)

    saved = []
    # The summary index is the number of preceding trial records.
    for trials, row in enumerate(rows):
        if row.get("type") == "summary":
            if (
                not is_count(row.get("planned"))
                or row["planned"] != trials
                or plan["planned"] != trials
                or next(rows, None) is not None
            ):
                raise ValueError(invalid)
            break

        trial_id = row.get("case_id")
        if row.get("type") != "trial" or not isinstance(trial_id, str) or not trial_id.strip():
            raise ValueError(invalid)
        if trial_id == case_id:
            saved.append(row)
    else:
        raise ValueError(invalid)

    if not saved:
        raise ValueError("case not present in a saved evaluation")

    io.out(
        stringify(
            eval_to_json(
                {
                    "type": "saved_case",
                    "case_id": case_id,
                    "evidence": plan["evidence"],
                    "original_mode": plan["mode"],
                    "live_sends": 0,
                }
            )
        )
    )
    for row in saved:
        io.out(stringify(eval_to_json(row)))
    return 0
