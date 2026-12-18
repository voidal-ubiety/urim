"""Check the CLI entry points of packages installed in a clean environment."""

import json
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

    lifecycle = json.loads(Path(__file__).with_name("model-lifecycle.json").read_bytes())
    for provider, model, hint in lifecycle["inactive"] + lifecycle["excluded"]:
        data = json.loads(registry.read_bytes())
        row = data["providers"][0]
        row["provider"] = provider
        row["models"][0]["model"] = model
        data["providers"] = [row]
        (work / "inactive.json").write_text(json.dumps(data))
        result = run("providers", "--registry", "inactive.json", "--out", "inactive.ts")
        assert result.returncode == 1 and hint in result.stderr, (model, result)
        assert not (work / "inactive.ts").exists()

    (work / "inactive.json").unlink()

    # Use temporary copies. An output alias must never truncate the source registry.
    source = work / "registry.json"
    link = work / "out/alias.ts"
    for kind in ("same", "symlink", "hardlink"):
        if kind == "symlink":
            link.symlink_to(source)
        elif kind == "hardlink":
            link.hardlink_to(source)
        target = "./registry.json" if kind == "same" else "out/alias.ts"
        result = run("providers", "--registry", "registry.json", "--out", target)
        assert result.returncode == 1 and not result.stdout, (kind, result)
        assert source.read_bytes() == registry.read_bytes()
        if kind != "same":
            assert link.samefile(source)
            link.unlink()

    # Resolve the directory link before applying "..", as the filesystem does.
    nested = work / "out/nested"
    nested.mkdir()
    directory_link = work / "nested-link"
    directory_link.symlink_to(nested, target_is_directory=True)
    result = run("providers", "--registry", "out/../registry.json", "--out", "nested-link/../../registry.json")
    assert result.returncode == 1 and not result.stdout, result
    assert source.read_bytes() == registry.read_bytes()
    directory_link.unlink()

    assert not list(work.rglob(".urim-*"))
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
