"""Compare importable wheel contents to the source package before installation."""

import sys
from pathlib import Path
from zipfile import ZipFile


def check(package: Path, wheel: Path) -> None:
    prefix = package.name + "/"
    sources = {
        path.relative_to(package.parent).as_posix(): path
        for path in package.rglob("*")
        if path.is_file() and (path.suffix == ".py" or path.name in {"py.typed", "CLI.md"})
    }
    differences = []
    with ZipFile(wheel) as archive:
        names = [n for n in archive.namelist() if n.startswith(prefix) and not n.endswith("/")]
        members = set(names)
        if len(names) != len(members):
            differences.append("duplicate package paths")
        for name in sorted(members | sources.keys()):
            if name not in sources:
                differences.append(f"extra {name}")
            elif name not in members:
                differences.append(f"missing {name}")
            elif archive.read(name) != sources[name].read_bytes():
                differences.append(f"changed {name}")
    if differences:
        raise SystemExit("wheel package mismatch: " + ", ".join(differences))
    print(f"{wheel.name} matches all {len(sources)} package files")


if __name__ == "__main__":
    source, distribution = sys.argv[1:]
    check(Path(source), Path(distribution))
