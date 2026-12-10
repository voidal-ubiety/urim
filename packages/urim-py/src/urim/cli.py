"""Generate provider constants from a registry file."""

from __future__ import annotations

import argparse
import json
import sys
from collections.abc import Sequence
from pathlib import Path
from typing import NoReturn, Protocol

from .providers import generate_providers_py, generate_providers_ts, parse_registry

USAGE = ("usage:", "  urim providers --registry <registry.json> --out <file.ts>")
_HELP = frozenset(("--help", "-h", "help"))


class CliIo(Protocol):
    def read_text(self, path: str) -> str: ...
    def write_text(self, path: str, text: str) -> None: ...
    def out(self, line: str) -> None: ...
    def err(self, line: str) -> None: ...


class FsIo:
    """Bind the command to the real filesystem and stdout/stderr."""

    def read_text(self, path: str) -> str:
        return Path(path).read_text("utf-8")

    def write_text(self, path: str, text: str) -> None:
        p = Path(path)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text, "utf-8", newline="")

    def out(self, line: str) -> None:
        sys.stdout.write(f"{line}\n")

    def err(self, line: str) -> None:
        sys.stderr.write(f"{line}\n")


class _Usage(Exception):
    pass


class _Parser(argparse.ArgumentParser):
    def error(self, message: str) -> NoReturn:
        raise _Usage(message)


def _usage(io: CliIo) -> int:
    for line in USAGE:
        io.err(line)
    return 1


def run(argv: Sequence[str], io: CliIo) -> int:
    """Run one command and return the exit code."""
    command, rest = (argv[0], list(argv[1:])) if argv else ("", [])
    if command in _HELP or any(arg in ("--help", "-h") for arg in rest):
        for line in USAGE:
            io.out(line)
        return 0
    if command != "providers":
        return _usage(io)

    parser = _Parser(
        prog="urim providers",
        add_help=False,
        allow_abbrev=False,
    )
    parser.add_argument("--registry", nargs="?")
    parser.add_argument("--out", nargs="?")
    parser.add_argument("--import", dest="import_from", nargs="?")
    try:
        args, _unknown = parser.parse_known_args(rest)
    except _Usage:
        return _usage(io)
    if args.registry is None or args.out is None:
        return _usage(io)

    try:
        registry = parse_registry(json.loads(io.read_text(args.registry)))
        generate = generate_providers_py if args.out.endswith(".py") else generate_providers_ts
        io.write_text(args.out, generate(registry, source=args.registry, import_from=args.import_from))
        io.out(f"wrote {args.out}{' (EXAMPLE DATA)' if registry['example'] else ''}")
        return 0
    except Exception as error:
        io.err(f"urim providers: {error}")
        return 1


def main(argv: Sequence[str] | None = None, io: CliIo | None = None) -> int:
    """Console entry point (``urim``)."""
    return run(sys.argv[1:] if argv is None else argv, io or FsIo())
