"""The linked PyPI quickstart runs offline and prints the documented output."""

import os
import re
import subprocess
import sys
import tomllib
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
REPO = ROOT.parents[1]
README = (ROOT / "README.md").read_text()


def test_readme_quickstart_runs_offline() -> None:
    example = "packages/conformance/first_user.py"
    for readme in (README, (REPO / "README.md").read_text()):
        assert f"{example})" in readme
        assert "`billing 1; auth 401 1`" in readme

    pytest.importorskip("httpx")
    env = {"PATH": os.environ.get("PATH", ""), "PYTHONPATH": str(ROOT / "src")}
    result = subprocess.run(
        [sys.executable, str(REPO / example)],
        capture_output=True,
        text=True,
        env=env,
        check=True,
    )
    assert result.stdout.strip() == "billing 1; auth 401 1"


def test_guides_distinguish_published_installs_from_the_source_build() -> None:
    version = tomllib.loads((ROOT / "pyproject.toml").read_text())["project"]["version"]
    for doc in (README, (REPO / "README.md").read_text()):
        command = re.search(r'pip install "urim\[httpx\]==([\w.]+)"', doc)
        assert command and command[1] == "0.1.0a1"
        assert version in doc
        assert re.search(r"source[\s\S]{0,120}eval compare", doc, re.IGNORECASE)
    assert not re.search(r"slice \d|Port of the urim-ts", README)
    assert "raise result.error" not in README
