"""Checks independent reference data, not future SDK conformance."""

import json
import math
from pathlib import Path

import pytest

from urim.envelope_read import read_envelope

ROOT = Path(__file__).resolve().parents[2]
PROFILE = json.loads((ROOT / "contracts/poc-1/contract.json").read_text())
CORPUS = json.loads((ROOT / "contracts/poc-1/cases.json").read_text())


def unit(value):
    return type(value) in (int, float) and math.isfinite(value) and 0 <= value <= 1


def safe_integer(value):
    return type(value) in (int, float) and math.isfinite(value) and value == int(value) and abs(value) <= 2**53 - 1


def pointer(root, path):
    for key in path:
        root = root[int(key)] if isinstance(root, list) else root[key]
    return root


def invalid_constant(value):
    raise ValueError(value)


def test_independent_corpus_scope():
    assert PROFILE["profile"] == CORPUS["profile"] == "urim/poc-1"
    assert PROFILE["targetEnvelope"] == "urim/2"
    assert CORPUS["evidenceKind"] == "synthetic"
    cases = CORPUS["cases"]
    assert len({v["id"] for v in cases}) == len(cases)
    for family in ("systemone", "decisions"):
        for kind in ("request", "result", "error"):
            assert any(v["request"]["family"] == family and v["expected"]["kind"] == kind for v in cases)
    raw_pair = [v["expected"]["projection"] for v in cases if v["id"] in ("raw_on", "raw_off")]
    assert len(raw_pair) == 2 and raw_pair[0] == raw_pair[1]


@pytest.mark.parametrize("v", CORPUS["cases"], ids=lambda v: v["id"])
def test_reference_data(v):
    assert len(v["rationale"]) > 20 and v["sources"]
    assert set(v["sources"]) <= set(PROFILE["sources"])
    expected, request = v["expected"], v["request"]
    if expected["kind"] == "error":
        w = v["witness"]
        actual = pointer(v, w["path"])
        rule = w["rule"]
        if rule == "unit_interval":
            assert not unit(actual)
        elif rule == "kind":
            assert actual != w["expected"]
        elif rule == "string_id":
            assert not isinstance(actual, str)
        elif rule == "missing_field":
            assert w["expected"] not in actual
        elif rule == "duplicate_names":
            assert len({x["name"] for x in actual}) != len(actual)
        elif rule == "unknown_id":
            assert actual not in w["expected"]
        elif rule == "distribution_keys":
            assert set(actual) != set(w["expected"])
        elif rule == "distribution_sum":
            values = [x["probability"] for x in actual] if isinstance(actual, list) else list(actual.values())
            assert all(unit(x) for x in values)
            assert abs(sum(values) - 1) > PROFILE["probabilityTolerance"]
        elif rule == "score_range":
            assert actual < 0 or actual > w["expected"]
        elif rule == "score_mean":
            mean = sum(int(k) * p for k, p in actual["probabilities"].items())
            assert abs(actual["score"] - mean) > PROFILE["expectationTolerance"]
        elif rule == "selected_mode":
            ps = actual["probabilities"]
            assert ps[actual["choice"]] < max(ps.values())
        elif rule == "unsupported":
            assert actual not in ("binary", "choice", "ordinal")
        elif rule == "criteria":
            assert request["family"] == "decisions" and actual is not None
        elif rule == "safe_integer":
            assert not safe_integer(actual)
        elif rule == "json":
            with pytest.raises(ValueError):
                json.loads(actual, parse_constant=invalid_constant)
        else:
            pytest.fail("Unreviewed witness rule: " + rule)
        assert expected["type"] == ("nonconformant_response" if "nativeReply" in v else "invalid_definition")
        return
    questions = request["questions"]
    assert 1 <= len(questions) <= PROFILE["maxQuestions"]
    assert len({q["id"] for q in questions}) == len(questions)
    for q in questions:
        assert isinstance(q["id"], str) and q["id"]
        if q["kind"] != "binary":
            options = q["options"] if q["kind"] == "choice" else q["levels"]
            assert 2 <= len(options) <= (PROFILE["maxChoiceOptions"] if q["kind"] == "choice" else 10)
            assert all(isinstance(o["id"], str) and o["id"] for o in options)
            assert len({o["id"] for o in options}) == len(options)
    if expected["kind"] == "request":
        body = expected["wire"]["body"]
        assert body["model"] == request["model"]
        state = body["state"] if request["family"] == "systemone" else body["input"][0]["content"][0]["data"]
        assert state == request["state"]
        names = list(body["questions"]) if request["family"] == "systemone" else [q["name"] for q in body["questions"]]
        assert names == [q["id"] for q in request["questions"]]
        for i, q in enumerate(request["questions"]):
            native = body["questions"][q["id"]] if request["family"] == "systemone" else body["questions"][i]
            assert native["instructions"] == q["instructions"]
            expected_type = (
                ("noul" if request["family"] == "systemone" else "predicate")
                if q["kind"] == "binary"
                else ("score" if q["kind"] == "ordinal" else "choice")
            )
            assert native["type"] == expected_type
            if q["kind"] == "binary" and q["criteria"] is not None:
                assert native["criteria"] == {"true": q["criteria"]["yes"], "false": q["criteria"]["no"]}
            if q["kind"] == "choice":
                options = q["options"]
                if request["family"] == "systemone":
                    assert native["criteria"] == {o["id"]: o["description"] for o in options}
                else:
                    assert native["choices"] == [{"value": o["id"], "description": o["description"]} for o in options]
            if q["kind"] == "ordinal":
                if request["family"] == "systemone":
                    assert native["criteria"] == [o["description"] for o in q["levels"]]
                else:
                    assert native["levels"] == [
                        {"label": o["id"], "description": o["description"]} for o in q["levels"]
                    ]
        return
    p = expected["projection"]
    assert p["modelIdentity"]["requested"] == request["model"] and p["modelIdentity"]["resolved"] is None
    assert p["modelIdentity"]["returned"] == v["nativeReply"]["body"]["model"]
    usage = v["nativeReply"]["body"]["usage"]
    assert p["usage"] == {"inputTokens": usage["input_tokens"], "outputTokens": usage["output_tokens"]}
    assert all(safe_integer(n) and n >= 0 for n in usage.values())
    assert [o["id"] for o in p["outcomes"]] == [q["id"] for q in request["questions"]]
    answered = sum(o["status"] == "answered" for o in p["outcomes"])
    status = (
        "accepted"
        if answered == len(p["outcomes"])
        else ("partial" if answered and request["acceptance"] == "partial" else "rejected")
    )
    assert p["acceptance"] == {"mode": request["acceptance"], "status": status}
    for q, o in zip(request["questions"], p["outcomes"], strict=True):
        answers = v["nativeReply"]["body"]["answers"]
        native = (
            answers[o["id"]] if request["family"] == "systemone" else next(a for a in answers if a["name"] == o["id"])
        )
        if o["status"] == "refused":
            assert "answer" not in o
            assert native["type"] == "refusal"
            continue
        a = o["answer"]
        assert a["kind"] == q["kind"]
        key = (
            ("noul" if request["family"] == "systemone" else "probability")
            if q["kind"] == "binary"
            else ("score" if q["kind"] == "ordinal" else "choice")
        )
        assert type(a["nativeValue"]) is type(native[key]) or (
            type(a["nativeValue"]) in (int, float) and type(native[key]) in (int, float)
        )
        assert a["nativeValue"] == native[key]
        assert a["confidence"]["nativeValue"] == (None if q["kind"] == "binary" else native["confidence"])
        if q["kind"] != "binary":
            assert unit(native["confidence"])
        if o["status"] == "abstained":
            assert o["id"] in v["policyRejectedIds"]
        if a["confidence"]["value"] is None:
            assert v["condition"] and a["confidence"]["source"] is None and a["confidence"]["formula"] is None
        else:
            assert unit(a["confidence"]["value"])
        if a["confidence"]["source"] == "native":
            assert a["confidence"]["value"] == a["confidence"]["nativeValue"]
            assert a["confidence"]["formula"] == "provider_unspecified"
        if q["kind"] == "binary":
            assert unit(a["nativeValue"])
            assert a["selectedOptionId"] == ("yes" if a["nativeValue"] >= 0.5 else "no")
            factor = 10 ** PROFILE["binaryConfidenceDecimals"]
            assert a["confidence"]["value"] == math.floor(abs(2 * a["nativeValue"] - 1) * factor + 0.5) / factor
            assert a["confidence"]["source"] == "urim_derived" and a["confidence"]["nativeValue"] is None
            assert a["confidence"]["formula"] == "binary_margin_v1"
            assert a["distribution"] is None
        elif a["distribution"] is not None:
            options = q["options"] if q["kind"] == "choice" else q["levels"]
            assert [x["optionId"] for x in a["distribution"]] == [x["id"] for x in options]
            for i, item in enumerate(a["distribution"]):
                probabilities = native["probabilities"]
                if request["family"] == "systemone":
                    supplied = probabilities[str(i) if q["kind"] == "ordinal" else item["optionId"]]
                else:
                    entry = next(
                        x
                        for x in probabilities
                        if x["label" if q["kind"] == "ordinal" else "value"] == item["optionId"]
                    )
                    supplied = entry["probability"]
                    if q["kind"] == "ordinal":
                        assert entry["value"] == i
                assert unit(supplied) and item["probability"] == supplied
            ps = [x["probability"] for x in a["distribution"]]
            assert all(unit(x) for x in ps) and abs(sum(ps) - 1) <= PROFILE["probabilityTolerance"]
            if q["kind"] == "ordinal":
                assert abs(a["nativeValue"] - sum(i * p for i, p in enumerate(ps))) <= PROFILE["expectationTolerance"]
                assert a["selectedOptionId"] == a["distribution"][ps.index(max(ps))]["optionId"]
            else:
                assert a["selectedOptionId"] in [x["id"] for x in options]
                if request["family"] == "systemone":
                    chosen = next(x["probability"] for x in a["distribution"] if x["optionId"] == a["selectedOptionId"])
                    assert chosen == max(ps)
        else:
            assert v["condition"] and a["selectedOptionId"] is None
    if request["captureRaw"]:
        assert expected["raw"] == v["nativeReply"]["body"]
    else:
        assert "raw" not in expected


def test_legacy_reader_major_version_boundary():
    legacy = json.loads((ROOT / "urim-ts/test/golden/envelope.v1.example.json").read_text())
    assert read_envelope({**legacy, "extraFutureField": True})[0]
    ok, issues = read_envelope({**legacy, "envelope": "urim/2"})
    assert not ok and any(i.path == "envelope" for i in issues)
