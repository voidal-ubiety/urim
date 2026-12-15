"""Validate CLI destinations and stage outputs alongside their final paths."""

from __future__ import annotations

import re
import shutil
from collections.abc import Iterable, Mapping
from pathlib import Path
from tempfile import mkdtemp


def _check_destination(path: Path) -> None:
    if path.is_symlink() or (path.exists() and not path.is_file()):
        raise ValueError("expected a regular file destination")


def validate_outputs(out: str, inputs: Iterable[str | None], markdown: str | None = None) -> None:
    sources = {Path(name).resolve() for name in inputs if name}
    destinations = [Path(out)]
    if markdown is not None:
        destinations.append(Path(markdown))
        page = Path(markdown).resolve()
        chart = re.compile(re.escape(str(page)) + r"\.(dataset|scatter)-\d+\.svg", re.IGNORECASE)
        if any(chart.fullmatch(str(path)) for path in sources | {Path(out).resolve()}):
            raise ValueError("output must differ from generated chart paths")

    for path in destinations:
        _check_destination(path)
        resolved = path.resolve()
        if resolved in sources or (
            path.exists() and any(source.exists() and path.samefile(source) for source in sources)
        ):
            raise ValueError("output must differ from inputs")
        sources.add(resolved)


def publish(files: Mapping[str, Iterable[str]]) -> None:
    staged: dict[Path, Path] = {}
    replaced: dict[Path, Path | None] = {}
    try:
        for name, chunks in files.items():
            path = Path(name)
            _check_destination(path)
            path.parent.mkdir(parents=True, exist_ok=True)
            folder = Path(mkdtemp(prefix=".urim-", dir=path.parent))
            staged[path] = folder
            with (folder / "output").open("w", encoding="utf-8", newline="") as target:
                target.writelines(chunks)

        for path, folder in staged.items():
            # A hard link preserves the original without copying a large export.
            # Only earlier replacements need a backup if a later rename fails.
            original = None
            if len(replaced) + 1 < len(staged) and path.exists():
                original = folder / "original"
                original.hardlink_to(path)

            (folder / "output").replace(path)
            replaced[path] = original
    except BaseException as error:
        failures = []
        for path, original in reversed(replaced.items()):
            try:
                if original is None:
                    path.unlink()
                else:
                    original.replace(path)
            except OSError:
                if original is not None:
                    del staged[path]
                failures.append(f"{path} (original at {original})" if original else str(path))
        if failures:
            raise OSError(f"could not restore {', '.join(failures)}") from error
        raise
    finally:
        for folder in staged.values():
            shutil.rmtree(folder)
