"""Enforce one naming convention across both SDKs and their consumers."""

import re
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
VERSION = re.compile(r"v[0-9]+", re.IGNORECASE)
DATA_VERSION = re.compile(r"v[0-9]+(?:beta)?")
# Public metric IDs describe a specific formula recorded in persisted decisions.
METRIC_NAMES = {"BinaryMarginV1", "BINARY_MARGIN_V1", "binary_margin_v1"}


@pytest.mark.parametrize("package", ["urim-ts", "urim-py", "conformance", "contracts"])
def test_no_generation_specific_names(package: str) -> None:
    paths = subprocess.check_output(
        ["git", "ls-files", "-z", "--", f"packages/{package}"], cwd=ROOT
    )
    assert paths, f"No tracked package files for {package}"
    violations = []
    for name in paths.decode().strip("\0").split("\0"):
        path = ROOT / name
        if VERSION.search(name):
            violations.append(name)
        if path.suffix not in {".ts", ".mts", ".cts", ".tsx", ".mjs", ".cjs", ".js", ".py", ".pyi", ".md"}:
            continue
        for n, line in enumerate(path.read_text().splitlines(), 1):
            for word in re.findall(r"\b[A-Za-z_][A-Za-z0-9_]*\b", line):
                # Standalone versions in URLs and data are independent of API names.
                if word in METRIC_NAMES or DATA_VERSION.fullmatch(word) or word == "V1":
                    continue
                if VERSION.search(word):
                    violations.append(f"{name}:{n} {word}")
    assert not violations, violations[:10]
