"""scripts/check-provider-names fails exactly when the vendor name sits outside the provider-source allowlist."""

import subprocess
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / "check-provider-names"
NAME = "Type" + "Safe"  # split so this file does not trip the guard


def git(repo: Path, *args: str) -> None:
    subprocess.run(["git", "-C", str(repo), *args], check=True, capture_output=True)


def run(repo: Path) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["bash", str(SCRIPT), str(repo)],
        check=False,
        capture_output=True,
        text=True,
    )


@pytest.fixture
def repo(tmp_path: Path) -> Path:
    git(tmp_path, "init", "-q")
    src = tmp_path / "packages/urim-ts/src"
    src.mkdir(parents=True)
    (src / "descriptors.ts").write_text(f"// {NAME} descriptor\n")
    (tmp_path / "README.md").write_text("neutral\n")
    git(tmp_path, "add", ".")
    return tmp_path


def test_allowlisted_provider_source_passes(repo: Path) -> None:
    assert run(repo).returncode == 0


@pytest.mark.parametrize("text", [NAME, NAME.lower(), NAME.upper()])
def test_any_case_outside_allowlist_fails(repo: Path, text: str) -> None:
    t = repo / "packages/urim-ts/test"
    t.mkdir(parents=True)
    (t / "x.test.ts").write_text(f"const p = '{text}';\n")
    git(repo, "add", ".")
    r = run(repo)
    assert r.returncode == 1 and "packages/urim-ts/test/x.test.ts" in r.stderr


def test_public_paths_limits_scope(repo: Path) -> None:
    (repo / "drafts").mkdir()
    (repo / "drafts/notes.md").write_text(f"{NAME}\n")
    (repo / ".public-paths").write_text("# comment\npackages/\nREADME.md\n")
    git(repo, "add", ".")
    assert run(repo).returncode == 0
    (repo / "README.md").write_text(f"{NAME}\n")
    assert run(repo).returncode == 1


def test_untracked_files_are_ignored(repo: Path) -> None:
    (repo / "scratch.txt").write_text(f"{NAME}\n")
    assert run(repo).returncode == 0


def test_contract_documentation_can_cite_its_native_sources(repo: Path) -> None:
    doc = repo / "packages/contracts/poc-1/README.md"
    doc.parent.mkdir(parents=True)
    doc.write_text(f"Source: https://docs.{NAME.lower()}.ai/api/system-one\n")
    git(repo, "add", ".")
    assert run(repo).returncode == 0


@pytest.mark.parametrize("name", ["cases.json", "contract.ts", "nested/README.md"])
def test_contract_documentation_exception_does_not_allow_fixture_or_code_names(repo: Path, name: str) -> None:
    path = repo / "packages/contracts/poc-1" / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(f"{NAME}\n")
    git(repo, "add", ".")
    assert run(repo).returncode == 1
