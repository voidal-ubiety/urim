"""`urim` CLI parity: every case in shared-fixtures/cli.vectors.json was produced by urim-ts src/cli.ts main()
with in-memory I/O. Same argv + same input files -> same exit code, lines and file bytes."""

import subprocess
import sys

import pytest
from conftest import SHARED, load

from urim.cli import main

V = load(SHARED / "cli.vectors.json")


class MemIo:
    def __init__(self, files):
        self.files, self.stdout, self.stderr = dict(files), [], []

    def read_text(self, path):
        if path not in self.files:
            raise FileNotFoundError(f"ENOENT {path}")
        return self.files[path]

    def write_text(self, path, text):
        self.files[path] = text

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
