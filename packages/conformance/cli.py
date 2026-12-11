"""Check the CLI entry points of packages installed in a clean environment."""

import os
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

registry = (
    Path(__file__).resolve().parents[1] / "urim-ts/test/fixtures/registry.example.json"
)


def check_cli(command: list[str], work: Path) -> bytes:
    work.mkdir()
    (work / "registry.json").write_bytes(registry.read_bytes())

    environment = {
        key: value
        for key, value in os.environ.items()
        if key not in {"NODE_OPTIONS", "PYTHONHOME", "PYTHONPATH"}
    }

    def run(*args: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [*command, *args],
            cwd=work,
            env=environment,
            capture_output=True,
            text=True,
            check=False,
        )

    help_result = run("--help")
    assert help_result.returncode == 0 and not help_result.stderr, help_result
    assert "  urim providers " in help_result.stdout, help_result
    for retired in ("emit", "fit"):
        assert f"  urim {retired} " not in help_result.stdout, help_result

    providers = run(
        "providers",
        "--registry",
        "registry.json",
        "--out",
        "out/providers.ts",
        "--import",
        "@voidal-ubiety/urim",
    )
    assert providers.returncode == 0 and not providers.stderr, providers
    assert providers.stdout == "wrote out/providers.ts (EXAMPLE DATA)\n", providers
    output = (work / "out/providers.ts").read_bytes()
    assert b'from "@voidal-ubiety/urim"' in output and b"Jev_1_14_0" in output, output

    for args in (
        ("emit", "unreadable-decision", "--out", "retired"),
        (
            "fit",
            "unreadable-decision",
            "--cases",
            "unreadable-cases",
            "--fake",
            "unreadable-replies",
            "--lock",
            "retired.json",
            "--yes",
        ),
    ):
        result = run(*args)
        assert result.returncode == 1 and not result.stdout, result
        assert result.stderr == help_result.stdout, result
    assert sorted(path.name for path in work.iterdir()) == ["out", "registry.json"]

    return output


if __name__ == "__main__":
    node_cli, python_cli = sys.argv[1:]
    with TemporaryDirectory() as directory:
        work = Path(directory)
        npm_output = check_cli([node_cli], work / "npm")
        python_output = check_cli([python_cli], work / "python")
        assert npm_output == python_output
        assert (
            check_cli(
                [str(Path(python_cli).with_name("python")), "-m", "urim"],
                work / "module",
            )
            == npm_output
        )
    print("Installed CLIs: help, provider output, and retired-command rejection match")
