"""Hand-authored malformed-native regressions through the real public decoder."""

import json
from dataclasses import replace
from pathlib import Path

import pytest
from conftest import JEV, OPENAI, SEVERITY, TRIAGE

from urim import decode_reply
from urim.camps.validation import EXPECTATION_TOLERANCE, PROBABILITY_TOLERANCE, validate_native_answers
from urim.types import Question, WireReply

BINARY = replace(TRIAGE, questions={"page": TRIAGE.questions["page"]})
CHOICE = replace(TRIAGE, questions={"team": TRIAGE.questions["team"]})
ORDINAL = replace(SEVERITY, questions={"sev": SEVERITY.questions["sev"]})


def reply(body):
    return WireReply(200, {"x-request-id": "req_validation"}, body, 1)


def run(family, d, name, a):
    answers = {name: a} if family == "systemone" else [{**a, "name": name}]
    return decode_reply(d, JEV if family == "systemone" else OPENAI, reply({"answers": answers}))


def rejected(r):
    assert not r.ok and r.error.type == "nonconformant_response"


@pytest.mark.parametrize("family", ["systemone", "decisions"])
@pytest.mark.parametrize("p", [1.5, -0.1, float("nan"), float("inf"), True])
def test_probability(family, p):
    kind, field = ("noul", "noul") if family == "systemone" else ("predicate", "probability")
    rejected(run(family, BINARY, "page", {"type": kind, field: p}))


@pytest.mark.parametrize("family", ["systemone", "decisions"])
def test_wrong_kind(family):
    field = "noul" if family == "systemone" else "probability"
    rejected(
        run(
            family,
            BINARY,
            "page",
            {
                "type": "choice",
                field: 0.9,
                "choice": "yes",
                "confidence": 0.9,
            },
        )
    )


@pytest.mark.parametrize("family", ["systemone", "decisions"])
@pytest.mark.parametrize("confidence", [7, True, None])
def test_confidence(family, confidence):
    ps = {k: int(k == "data") for k in ("billing", "platform", "identity", "data")}
    probabilities = ps if family == "systemone" else [{"value": k, "probability": p} for k, p in ps.items()]
    rejected(
        run(
            family,
            CHOICE,
            "team",
            {
                "type": "choice",
                "choice": "data",
                "confidence": confidence,
                "probabilities": probabilities,
            },
        )
    )


@pytest.mark.parametrize("family", ["systemone", "decisions"])
def test_incomplete_distribution(family):
    ps = {"data": 1} if family == "systemone" else [{"value": "data", "probability": 1}]
    rejected(
        run(
            family,
            CHOICE,
            "team",
            {
                "type": "choice",
                "choice": "data",
                "confidence": 0.9,
                "probabilities": ps,
            },
        )
    )


@pytest.mark.parametrize("family", ["systemone", "decisions"])
@pytest.mark.parametrize("score", [999, 0.2])
def test_expected_score(family, score):
    ps = (
        {
            "0": 0.1,
            "1": 0.1,
            "2": 0.8,
        }
        if family == "systemone"
        else [
            {
                "label": label,
                "value": i,
                "probability": 0.8 if i == 2 else 0.1,
            }
            for i, label in enumerate(("low", "mid", "high"))
        ]
    )
    rejected(
        run(
            family,
            ORDINAL,
            "sev",
            {
                "type": "score",
                "score": score,
                "confidence": 0.7,
                "probabilities": ps,
                "legend": {
                    "0": "l",
                    "1": "m",
                    "2": "h",
                },
            },
        )
    )


@pytest.mark.parametrize("name", [None, "unknown", "page"])
def test_correlation(name):
    a = {
        "type": "predicate",
        "name": name,
        "probability": 0.9,
    }
    r = decode_reply(BINARY, OPENAI, reply({"answers": [a, a] if name == "page" else [a]}))
    rejected(r)
    assert r.error.request_id == "req_validation"


def test_refusal_cannot_hide_malformed_sibling():
    rejected(
        decode_reply(
            SEVERITY,
            OPENAI,
            reply(
                {
                    "answers": [
                        {"type": "refusal", "name": "sev"},
                        {
                            "type": "predicate",
                            "name": "page",
                            "probability": 1.5,
                        },
                    ]
                }
            ),
        )
    )


CONTRACT = Path(__file__).resolve().parents[2] / "contracts/poc-1"
CORPUS = json.loads((CONTRACT / "cases.json").read_text())


def test_profile_tolerances():
    profile = json.loads((CONTRACT / "contract.json").read_text())
    assert profile["probabilityTolerance"] == PROBABILITY_TOLERANCE
    assert profile["expectationTolerance"] == EXPECTATION_TOLERANCE


@pytest.mark.parametrize(
    "v",
    [v for v in CORPUS["cases"] if "nativeReply" in v and "bodyText" not in v["nativeReply"]],
    ids=lambda v: v["id"],
)
def test_native_contract_witness(v):
    if v["id"] == "integer_order":
        # Python preserves insertion order, but the shared V1 JS object cannot express this ordered order.
        assert [o["id"] for o in v["request"]["questions"][0]["levels"]] == ["10", "2", "1"]
        return
    questions = {}
    for q in v["request"]["questions"]:
        kind = q["kind"]
        options = (
            {"yes": "yes", "no": "no"}
            if kind == "binary"
            else {o["id"]: o["description"] for o in q["options" if kind == "choice" else "levels"]}
        )
        questions[q["id"]] = Question(
            "noul" if kind == "binary" else "score" if kind == "ordinal" else "choice", q["instructions"], options
        )
    d = replace(TRIAGE, questions=questions)
    before = json.dumps(v["nativeReply"]["body"], sort_keys=True)
    answers, issue = validate_native_answers(
        d, v["nativeReply"]["body"], v["request"]["family"], unavailable_sentinel=v["id"] == "conditional_unavailable"
    )
    assert (answers is not None) == (v["expected"]["kind"] == "result"), issue
    assert json.dumps(v["nativeReply"]["body"], sort_keys=True) == before


def test_prototype_looking_question_id():
    d = replace(BINARY, questions={"__proto__": TRIAGE.questions["page"]})
    r = decode_reply(d, JEV, reply({"answers": {"__proto__": {"type": "noul", "noul": 1}}}))
    assert r.ok and r.answers["__proto__"].value == "yes"


def test_ordinal_tie_uses_declared_order():
    r = run(
        "decisions",
        ORDINAL,
        "sev",
        {
            "type": "score",
            "score": 0.5,
            "confidence": 0,
            "probabilities": [
                {
                    "label": "high",
                    "value": 2,
                    "probability": 0,
                },
                {
                    "label": "mid",
                    "value": 1.0,
                    "probability": 0.5,
                },
                {
                    "label": "low",
                    "value": 0,
                    "probability": 0.5,
                },
            ],
        },
    )
    assert r.ok and r.answers["sev"].value == "low" and r.answers["sev"].native["value"] == 0.5


def test_boolean_ordinal_position_is_not_zero():
    r = run(
        "decisions",
        ORDINAL,
        "sev",
        {
            "type": "score",
            "score": 0.5,
            "confidence": 0,
            "probabilities": [
                {
                    "label": "low",
                    "value": False,
                    "probability": 0.5,
                },
                {
                    "label": "mid",
                    "value": 1,
                    "probability": 0.5,
                },
                {
                    "label": "high",
                    "value": 2,
                    "probability": 0,
                },
            ],
        },
    )
    rejected(r)


def test_huge_native_integer_is_rejected_without_overflow():
    rejected(run("systemone", BINARY, "page", {"type": "noul", "noul": 10**1000}))
