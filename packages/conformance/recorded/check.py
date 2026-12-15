"""Exercise a recorded comparison and inspect a saved case with the installed CLI."""

import hashlib
import json
import subprocess
import sys
from pathlib import Path

command, decision = sys.argv[1:]
cases = Path("cases.jsonl")
raw = cases.read_bytes().rstrip() + b"\r\n"
cases.write_bytes(raw)


def compare(report: str, *args: str) -> int:
    return subprocess.run(
        [
            command, "eval", "compare", "--decision", decision, "--cases", str(cases),
            "--recordings", "replies.jsonl", "--out", report, *args,
        ],
        capture_output=True,
    ).returncode


assert compare("out.jsonl", "--action", "urgent", "--markdown", "result.md") == 0
report = Path("out.jsonl")
original = report.read_bytes()
rows = [json.loads(line) for line in original.splitlines()]
assert rows[0]["evidence"]["casesSha256"] == "sha256:" + hashlib.sha256(raw).hexdigest()
assert [row["match"] for row in rows[1:-1]] == [True, True, False, None]
assert [row["expected"]["urgent"] for row in rows[1:-1]] == ["no", "yes", "no", "yes"]
assert rows[1]["expected"]["team"] == "billing"
assert rows[4]["error"]["code"] == "auth"
assert rows[4]["observed"] is None
assert rows[-1]["liveSends"] == 0

# Equivalent string labels must grade identically, while preserving the original input digest.
labels = [json.loads(line) for line in raw.splitlines()]
for row, label in zip(labels, ("no", "yes", "no", "yes"), strict=True):
    row["expected"]["urgent"] = label
cases.write_text("".join(json.dumps(row) + "\n" for row in labels))
assert compare("strings.jsonl", "--action", "urgent") == 0
strings = [json.loads(line) for line in Path("strings.jsonl").read_bytes().splitlines()]
assert strings[0]["evidence"]["casesSha256"] != rows[0]["evidence"]["casesSha256"]
assert strings[1:] == rows[1:]
cases.write_bytes(raw)


def inspect(file: Path) -> subprocess.CompletedProcess[bytes]:
    return subprocess.run(
        [command, "eval", "inspect", "--report", str(file), "--case", "c01"],
        capture_output=True,
    )


saved = inspect(report)
assert saved.returncode == 0
assert json.loads(saved.stdout.splitlines()[1]) == rows[1]

# Two completed runs must never share the first run's evidence.
other = Path("other.jsonl")
assert compare(str(other), "--revision", "second-run") == 0
second = inspect(other)
assert second.returncode == 0
assert json.loads(second.stdout.splitlines()[0])["evidence"]["revision"] == "second-run"

broken = Path("broken.jsonl")
for data in (original + other.read_bytes(), b"\n".join(original.splitlines()[:-1])):
    broken.write_bytes(data)
    rejected = inspect(broken)
    assert rejected.returncode == 1 and not rejected.stdout, rejected
    assert b"one complete comparison" in rejected.stderr

chart = Path("result.md.dataset-1.svg")
assert chart.read_text().startswith("<svg")
assert compare(str(chart), "--markdown", "result.md") != 0
assert chart.read_text().startswith("<svg")

# A failed export must preserve an earlier report, even when a chart cannot be replaced.
Path("blocked.md.dataset-1.svg").mkdir()
assert compare("out.jsonl", "--markdown", "blocked.md") != 0
assert report.read_bytes() == original
assert not Path("blocked.md").exists()
assert not list(Path().glob(".urim-*"))
# Treat links to prior reports as user-owned inputs, not replaceable chart files.
link = Path("linked.md.dataset-1.svg")
link.symlink_to(report)
assert compare("new.jsonl", "--markdown", "linked.md") != 0
assert link.is_symlink() and report.read_bytes() == original
assert not Path("linked.md").exists()
assert not Path("new.jsonl").exists()
print("Recorded evaluation, saved-case inspection and output protection passed")


# Exercise the same public policy import used by a recorded comparison.
routing_file = Path("routing.json")
routing_bytes = routing_file.read_bytes()
try:
    for field in ("on", "prices", "entry"):
        routing = json.loads(routing_bytes)
        prices = routing["cost"]["prices"]
        if field == "on":
            routing["on"] = {"provider_unavailable": False}
        elif field == "prices":
            prices["entry"] = {}
        else:
            entry = prices["entries"][routing["targets"][0]["tierId"]]
            entry["perCal"] = entry.pop("perCall")
        routing_file.write_text(json.dumps(routing), encoding="utf-8")
        assert compare("out.jsonl") == 1, field
        assert report.read_bytes() == original
finally:
    routing_file.write_bytes(routing_bytes)
print("Invalid fallback and pricing inputs rejected before report replacement")
