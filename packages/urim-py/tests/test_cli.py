"""`urim` CLI parity: every case in shared-fixtures/cli.vectors.json was produced by urim-ts src/cli.ts main()
with in-memory I/O. Same argv + same input files -> same exit code, lines and file bytes."""

import json
import subprocess
import sys

import pytest
from conftest import SHARED, load

from urim.cli import main
from urim.cli_files import publish

V = load(SHARED / "cli.vectors.json")


class MemIo:
    def __init__(self, files):
        self.files, self.stdout, self.stderr = dict(files), [], []

    def read_text(self, path):
        if path not in self.files:
            raise FileNotFoundError(f"ENOENT {path}")
        return self.files[path]

    def read_lines(self, path):
        return iter(self.read_text(path).splitlines())

    def publish(self, outputs):
        for path, chunks in outputs.items():
            self.files[path] = "".join(chunks)

    def out(self, line):
        self.stdout.append(line)

    def err(self, line):
        self.stderr.append(line)


@pytest.mark.parametrize("case", V["cases"], ids=[c["name"] for c in V["cases"]])
def test_cli_matches_ts(case):
    io = MemIo(V["inputs"])
    assert main(case["argv"], io) == case["exit"]
    assert io.stdout == case["stdout"]
    assert io.stderr == case["stderr"]
    written = {k: v for k, v in io.files.items() if V["inputs"].get(k) != v}
    assert written == case["written"]


def test_providers_to_a_py_file_writes_a_python_module():
    io = MemIo(V["inputs"])
    assert main(["providers", "--registry", "registry.json", "--out", "gen/providers.py"], io) == 0
    ns: dict = {}
    exec(compile(io.files["gen/providers.py"], "providers.py", "exec"), ns)
    assert ns["FakeSystemOne"].Jev_1_14_0.id == "fake-systemone/jev@1.14.0"
    assert ns["OpenAI"].Gpt6Luna_0_0_0.camp == "decisions"


@pytest.mark.parametrize("flag", ["--help", "-h"])
def test_console_help_prints_usage_and_exits_0(flag):
    r = subprocess.run(
        [sys.executable, "-m", "urim", flag],
        capture_output=True,
        text=True,
        check=False,
    )
    assert r.returncode == 0, r.stderr
    assert r.stdout.startswith("usage:\n  urim providers ")
    assert r.stderr == ""


def test_help_lists_provider_generation_and_comparison_and_retired_commands_do_not_load_inputs():
    help_io = MemIo({})
    assert main(["--help"], help_io) == 0
    assert any("urim man" in line for line in help_io.stdout)
    assert help_io.stdout[1].startswith("  urim providers ")
    assert help_io.stdout[2].startswith("  urim eval compare ")
    assert help_io.stdout[3].startswith("  urim eval inspect ")
    for argv in (
        ["emit", "unreadable.py", "--out", "retired"],
        [
            "fit",
            "unreadable.py",
            "--cases",
            "unreadable.jsonl",
            "--fake",
            "unreadable.json",
            "--lock",
            "retired.json",
        ],
    ):
        io = MemIo({})
        assert main(argv, io) == 1
        assert io.stdout == []
        assert io.stderr == help_io.stdout
        assert io.files == {}


def test_compare_rejects_ambiguous_transport_selection_before_reading_a_case_or_decision():
    io = MemIo({})
    assert (
        main(
            [
                "eval",
                "compare",
                "--decision",
                "decision.py",
                "--cases",
                "cases.jsonl",
                "--out",
                "report.jsonl",
                "--live",
                "--recordings",
                "native.jsonl",
            ],
            io,
        )
        == 1
    )
    assert "at most one transport mode" in io.stderr[0]


@pytest.mark.parametrize("argv", [["eval", "compare", "-h"], ["help", "eval", "compare"], ["man"]])
def test_offline_manual(argv):
    io = MemIo({})
    assert main(argv, io) == 0
    assert "SVG charts beside the Markdown file" in "\n".join(io.stdout)
    assert io.files == {}
    assert main(["help", "eval", "typo"], MemIo({})) == 1


@pytest.mark.parametrize(
    ("cases", "out"),
    [("cases.jsonl", "./report.md.dataset-1.svg"), ("report.md.scatter-2.svg", "result.jsonl")],
)
def test_compare_reserves_generated_charts_before_loading_decision(cases, out):
    io = MemIo({out: "previous"})
    args = [
        "eval",
        "compare",
        "--decision",
        "missing.py",
        "--cases",
        cases,
        "--out",
        out,
        "--markdown",
        "report.md",
    ]
    assert main(args, io) == 1
    assert "output must differ" in io.stderr[0]
    assert io.files[out] == "previous"


def test_evidence_text_preserves_crlf_and_utf8(tmp_path):
    from urim.cli import FsIo

    raw = "café\r\nlast".encode()
    path = tmp_path / "cases.jsonl"
    path.write_bytes(raw)
    assert FsIo().read_text(str(path)).encode() == raw


def test_target_summary_visits_each_trial_a_bounded_number_of_times():
    from test_execution import setup

    from urim.eval_cli import CompareCase, _summarize_target

    _, policy, _ = setup()
    target = policy.targets[0]
    visits = 0

    class Row(dict):
        def __getitem__(self, key):
            nonlocal visits
            if key == "case_id":
                visits += 1
            return super().__getitem__(key)

    cases = [CompareCase(str(i), {}, None) for i in range(80)]
    rows = [
        Row(
            target=target.tier_id,
            case_id=case.case_id,
            repeat=1,
            status="answered",
            match=True,
            expected={},
            observed={},
            complete=True,
            model={"returned": "fixture", "resolved": "fixture"},
            request=None,
        )
        for case in cases
    ]
    assert _summarize_target(target, rows, cases, 1)["complete_repeat_cases"] == len(cases)
    assert visits <= 5 * len(rows)


def test_live_comparison_reuses_one_pool_without_cookies(monkeypatch):
    import asyncio

    import httpx

    from urim.eval_cli import TrialHttp, comparison_http

    requests = []
    opened = []
    real_client = httpx.AsyncClient

    def reply(request):
        requests.append(request)
        return httpx.Response(200, headers={"set-cookie": "fixture=first"}, json={})

    def open_client():
        client = real_client(transport=httpx.MockTransport(reply))
        opened.append(client)
        return client

    async def run():
        async with comparison_http(False) as replay:
            assert replay is None and not opened
        async with comparison_http(True) as pool:
            for _ in range(2):
                trial = TrialHttp(pool)
                async with trial.stream("POST", "https://example.invalid") as response:
                    assert [chunk async for chunk in response.aiter_bytes()] == [b"{}"]
                assert trial.calls == 1

    monkeypatch.setattr(httpx, "AsyncClient", open_client)
    asyncio.run(run())
    assert len(opened) == 1 and opened[0].is_closed
    assert len(requests) == 2 and all("cookie" not in request.headers for request in requests)


def test_generate_providers_with_numeric_and_empty_namespaces():
    data = json.loads(V["inputs"]["registry.json"])
    data["providers"][0]["models"][0]["model"] = "3-mini"
    data["providers"][1]["models"] = []
    io = MemIo({"registry.json": json.dumps(data)})
    for path in ("providers.py", "providers.ts"):
        assert main(["providers", "--registry", "registry.json", "--out", path], io) == 0
    assert 'from "@voidal-ubiety/urim"' in io.files["providers.ts"]
    ns = {}
    exec(compile(io.files["providers.py"], "providers.py", "exec"), ns)
    assert ns["FakeSystemOne"]._3Mini_1_14_0.model == "3-mini"


@pytest.mark.parametrize("name", ["class", "await", "Object", "tier", "Cloudflare"])
def test_reject_invalid_provider_namespace(name):
    data = json.loads(V["inputs"]["registry.json"])
    data["providers"][0]["namespace"] = name
    io = MemIo({"registry.json": json.dumps(data)})
    assert main(["providers", "--registry", "registry.json", "--out", "out.py"], io) == 1
    assert "namespace" in io.stderr[0]
    assert "out.py" not in io.files


def test_provider_generation_never_replaces_the_registry():
    io = MemIo(V["inputs"])
    args = ["providers", "--registry", "registry.json", "--out", "./registry.json"]
    assert main(args, io) == 1
    assert "output must differ" in io.stderr[0]
    assert io.files == V["inputs"]
    assert not io.stdout


def test_late_replacement_failure_restores_old_reports_and_removes_new_charts(tmp_path):
    report = tmp_path / "report.md"
    chart = tmp_path / "chart.svg"
    data = tmp_path / "trials.jsonl"
    report.write_text("original")

    def rows():
        yield "trial"
        # The final destination becomes a directory after validation and before rename.
        data.mkdir()

    with pytest.raises(IsADirectoryError):
        publish(
            {
                str(report): ["replacement"],
                str(chart): ["chart"],
                str(data): rows(),
            }
        )
    assert report.read_text() == "original"
    assert set(tmp_path.iterdir()) == {report, data}


def test_action_scoring_reads_each_trial_once_and_aligns_repeats_by_identity():
    from collections import Counter

    from urim.eval_analysis import analyze_actions, group_trials

    reads = Counter()

    class Row(dict):
        def __getitem__(self, key):
            reads[key] += 1
            return super().__getitem__(key)

    targets = [f"model-{i}" for i in range(40)]
    baseline = targets[-1]
    rows = []
    for target in targets:
        primary = target == baseline
        for repeat in (1, 2) if primary else (2, 1):
            selected = "yes" if repeat == 1 else "no" if primary else None
            question = {
                "id": "flag",
                "expected": "yes",
                "selected": selected,
            }
            rows.append(
                Row(
                    case_id="one",
                    repeat=repeat,
                    target=target,
                    questions=[question],
                )
            )

    grader = ("exact", {"yes": "yes", "no": "no"})
    rules = [
        {
            "name": "miss",
            "expected": "yes",
            "actual": "no",
        }
    ]
    result = analyze_actions(group_trials(targets, rows), baseline, "flag", grader, rules)

    assert [item["target"] for item in result["targets"]] == targets
    assert result["targets"][-1]["mistakes"][0]["keys"] == [["one", 2]]
    changes = result["comparisons"][0]["changes"]
    assert [item["disposition"] for item in changes] == ["noncomparable", "unchanged"]
    assert (reads["target"], reads["questions"]) == (len(rows), len(rows))


def test_inspect_waits_for_one_complete_comparison_before_printing_a_case():
    plan = {
        "type": "plan",
        "mode": "replay",
        "planned": 1,
        "evidence": {"revision": "before"},
    }
    trial = {"type": "trial", "caseId": "c01"}
    summary = {"type": "summary", "planned": 1}
    run = [plan, trial, summary]
    other = {**plan, "evidence": {"revision": "after"}}

    def inspect(rows, case_id="c01"):
        io = MemIo({"report": "\r\n\n".join(map(json.dumps, rows))})
        code = main(["eval", "inspect", "--report", "report", "--case", case_id], io)
        return code, io

    code, io = inspect(run)
    assert code == 0
    assert json.loads(io.stdout[0])["evidence"]["revision"] == "before"
    assert json.loads(io.stdout[1]) == trial

    code, io = inspect(run, "absent")
    assert code == 1
    assert "case not present" in io.stderr[0]

    for rows in [
        [*run, other, trial, summary],
        [plan, other, trial, summary],
        [trial, plan, summary],
        [plan, trial],
        [plan, trial, trial, summary],
        [plan, trial, {**summary, "planned": 2}],
        [plan, trial, {**summary, "planned": True}],
        [{**plan, "planned": True}, trial, summary],
        [{**plan, "evidence": None}, trial, summary],
        [*run, summary],
        [*run, trial],
    ]:
        code, io = inspect(rows)
        assert code == 1, rows
        assert not io.stdout
        assert "one complete comparison" in io.stderr[0]


def test_only_noul_accepts_boolean_expectations_even_when_other_questions_use_yes_no_ids():
    from urim import Choice, Noul, QuestionOption, Score
    from urim.eval_cli import _cases

    options = (QuestionOption("no", "Negative"), QuestionOption("yes", "Positive"))
    questions = [
        Noul(id="is_urgent", instructions="Is service blocked?"),
        Choice(
            id="route",
            instructions="Escalate?",
            options=options,
        ),
        Score(
            id="impact",
            instructions="Rate the impact.",
            levels=options,
        ),
    ]
    case = {"caseId": "c01", "input": {"is_urgent": False}}
    for value, label in [(True, "yes"), (False, "no"), ("yes", "yes"), ("no", "no")]:
        expected = {
            "is_urgent": value,
            "route": "no",
            "impact": "yes",
        }
        parsed = _cases(json.dumps({**case, "expected": expected}), questions)[0]
        assert parsed.input == case["input"]
        assert parsed.expected == {**expected, "is_urgent": label}
    assert _cases(json.dumps(case), questions)[0].expected is None

    for invalid in (
        {"route": False},
        {"impact": True},
        {"missing": False},
        {"is_urgent": 0},
        {"is_urgent": 1},
        {"is_urgent": "false"},
        {"is_urgent": None},
        {"is_urgent": True, "route": False},
    ):
        with pytest.raises(ValueError, match="authored question and option IDs"):
            _cases(json.dumps({**case, "expected": invalid}), questions)


def test_case_labels_use_only_their_own_questions_options():
    from urim.eval_cli import _cases
    from urim.question import ChoiceQuestion, QuestionOption

    questions = [
        ChoiceQuestion(
            id=name,
            instructions="Choose a queue.",
            options=(QuestionOption(name, "Local"), QuestionOption("other", "Escalate")),
        )
        for name in ("queue_0", "queue_1")
    ]
    case = {"caseId": "c01", "input": {}}
    expected = {question.id: question.id for question in questions}
    assert _cases(json.dumps({**case, "expected": expected}), questions)[0].expected == expected

    for invalid in ({"queue_0": "queue_1"}, {"constructor": "other"}, {"queue_0": 0}):
        with pytest.raises(ValueError, match="authored question and option IDs"):
            _cases(json.dumps({**case, "expected": invalid}), questions)
