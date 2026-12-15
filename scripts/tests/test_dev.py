"""scripts/dev: help, unknown commands and subcommand dispatch (DEV_DRY_RUN=1 prints instead of running)."""

import os
import subprocess
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / "dev"
SUBCOMMANDS = ["setup", "test", "check", "build", "pack-check", "clean", "help"]


def run(*args: str, dry: bool = True, **env: str) -> subprocess.CompletedProcess[str]:
    full_env = {k: v for k, v in os.environ.items() if k not in ("PYTHONS", "TOOLS", "DEV_DRY_RUN")}
    full_env.update(env)
    if dry:
        full_env["DEV_DRY_RUN"] = "1"
    return subprocess.run(
        [str(SCRIPT), *args],
        check=False,
        capture_output=True,
        text=True,
        env=full_env,
    )


@pytest.mark.parametrize("args", [(), ("help",), ("--help",), ("-h",)])
def test_help_lists_every_subcommand(args: tuple[str, ...]) -> None:
    r = run(*args)
    assert r.returncode == 0
    for sub in SUBCOMMANDS:
        assert sub in r.stdout


def test_unknown_command_fails_with_help() -> None:
    r = run("nope")
    assert r.returncode != 0
    assert "unknown command: nope" in r.stderr
    assert "setup" in r.stdout


def test_test_defaults_to_both_ports() -> None:
    r = run("test")
    assert r.returncode == 0
    assert "pytest" in r.stdout and "npm test" in r.stdout


def test_test_py_only() -> None:
    r = run("test", "py")
    assert "pytest" in r.stdout and "npm test" not in r.stdout


def test_test_ts_only() -> None:
    r = run("test", "ts")
    assert "npm test" in r.stdout and "pytest" not in r.stdout


def test_test_bad_port_fails() -> None:
    assert run("test", "rust").returncode != 0


def test_check_defaults_to_venv() -> None:
    r = run("check")
    assert r.returncode == 0
    assert "PYTHONS=" in r.stdout and ".venv/bin/python" in r.stdout and "packages/check.sh" in r.stdout


def test_check_respects_env_overrides() -> None:
    r = run("check", PYTHONS="/x/py /y/py", TOOLS="/x")
    assert "PYTHONS=/x/py /y/py" in r.stdout and "TOOLS=/x" in r.stdout


def test_setup_installs_all_extras_and_npm_ci() -> None:
    r = run("setup")
    assert r.returncode == 0
    assert "packages/urim-py[dev,pydantic,httpx]" in r.stdout
    assert "npm ci" in r.stdout


def test_build_covers_both_ports() -> None:
    r = run("build")
    assert "npm run build" in r.stdout and "build" in r.stdout and "urim-py" in r.stdout


def test_clean_keeps_venv_unless_all() -> None:
    assert ".venv" not in run("clean").stdout
    assert ".venv" in run("clean", "--all").stdout


def test_clean_rejects_bad_flag() -> None:
    assert run("clean", "--everything").returncode != 0


def test_pack_check_dry_run() -> None:
    r = run("pack-check")
    assert r.returncode == 0
    assert "npm pack --json" in r.stdout and "wheel" in r.stdout
    assert "<npm-reported-filename>" in r.stdout
    assert "packages/conformance/cli.py" in r.stdout


@pytest.mark.parametrize("pack_status", [0, 23])
def test_pack_check_selects_reported_scoped_archive_and_preserves_failures(tmp_path: Path, pack_status: int) -> None:
    npm = tmp_path / "npm"
    npm.write_text(
        """#!/usr/bin/env bash
set -eu
case "$1" in
  pack)
    if [ "$PACK_STATUS" != 0 ]; then exit "$PACK_STATUS"; fi
    json=0
    while [ "$1" != "--pack-destination" ]; do
      if [ "$1" = "--json" ]; then json=1; fi
      shift
    done
    printf '%s\n' "$2" > "$PACK_TRACE"
    touch "$2/voidal-ubiety-urim-0.0.57-alpha.12.tgz" "$2/urim-stale.tgz" "$2/voidal-ubiety-urim-stale.tgz"
    if [ "$json" = 1 ]; then
      printf '%s\n' '[{"filename":"voidal-ubiety-urim-0.0.57-alpha.12.tgz"}]'
    else
      printf '%s\n' 'voidal-ubiety-urim-0.0.57-alpha.12.tgz'
    fi
    ;;
  init) ;;
  install)
    printf '%s\n' "${@: -1}" > "$INSTALL_TRACE"
    exit 37
    ;;
  *) exit 96 ;;
esac
"""
    )
    npm.chmod(0o755)
    packed = tmp_path / "packed"
    installed = tmp_path / "installed"
    result = run(
        "pack-check",
        dry=False,
        PATH=os.pathsep.join((str(tmp_path), os.environ["PATH"])),
        PACK_TRACE=str(packed),
        INSTALL_TRACE=str(installed),
        PACK_STATUS=str(pack_status),
    )
    if pack_status:
        assert result.returncode == pack_status
        assert not installed.exists()
        return
    assert result.returncode == 37
    pack_dir = Path(packed.read_text().strip())
    assert Path(installed.read_text().strip()) == pack_dir / "voidal-ubiety-urim-0.0.57-alpha.12.tgz"
    assert not pack_dir.exists()


@pytest.mark.parametrize("change", ["clean", "extra", "missing", "changed"])
def test_wheel_matches_python_package(tmp_path: Path, change: str) -> None:
    import sys
    from zipfile import ZipFile

    package = tmp_path / "urim"
    package.mkdir()
    (package / "__init__.py").write_bytes(b"")
    (package / "py.typed").write_bytes(b"")
    wheel = tmp_path / "urim-test.whl"
    with ZipFile(wheel, "w") as archive:
        archive.writestr("urim/__init__.py", b"# stale" if change == "changed" else b"")
        if change != "missing":
            archive.writestr("urim/py.typed", b"")
        if change == "extra":
            archive.writestr("urim/removed.py", b"")
        archive.writestr("urim-test.dist-info/RECORD", b"")
    result = subprocess.run(
        [sys.executable, SCRIPT.with_name("check-wheel.py"), package, wheel],
        capture_output=True,
        text=True,
    )
    assert result.returncode == (0 if change == "clean" else 1), result.stderr
    if change != "clean":
        assert change in result.stderr
