"""Urim command-line entry points."""

from __future__ import annotations

import argparse
import asyncio
import json
import sys
from collections.abc import Iterable, Iterator, Mapping, Sequence
from importlib.resources import files
from pathlib import Path
from typing import NoReturn, Protocol

from .cli_files import publish, validate_outputs
from .eval_cli import EVAL_USAGE, INSPECT_USAGE, compare_providers, inspect_evaluation
from .providers import generate_providers_py, generate_providers_ts, parse_registry

USAGE = (
    "usage:",
    "  urim providers --registry <registry.json> --out <file.ts>",
    EVAL_USAGE,
    INSPECT_USAGE,
    "  urim help <command>     Show options and examples (e.g. urim help eval compare).",
    "  urim man                Read the complete offline manual.",
)


class CliIo(Protocol):
    def read_text(self, path: str) -> str: ...
    def read_lines(self, path: str) -> Iterator[str]: ...
    def publish(self, files: Mapping[str, Iterable[str]]) -> None: ...
    def out(self, line: str) -> None: ...
    def err(self, line: str) -> None: ...


class FsIo:
    """Bind the command to the real filesystem and stdout/stderr."""

    def read_text(self, path: str) -> str:
        # Evidence binds to the original UTF-8 bytes, including CRLF.
        return Path(path).read_bytes().decode("utf-8")

    def read_lines(self, path: str) -> Iterator[str]:
        with Path(path).open(encoding="utf-8") as source:
            yield from source

    publish = staticmethod(publish)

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


def _show_help(topic: str, io: CliIo) -> int:
    if not topic:
        for line in USAGE:
            io.out(line)
        return 0

    manual = files("urim").joinpath("CLI.md").read_text(encoding="utf-8").rstrip()
    if topic == "man":
        io.out(manual)
        return 0

    for section in manual.split("\n## ")[1:]:
        if section.startswith(f"urim {topic}\n"):
            io.out(section.rstrip())
            return 0

    io.err(f"Unknown help topic: {topic}. Run urim --help to list commands.")
    return 1


def run(argv: Sequence[str], io: CliIo) -> int:
    """Run one command and return the exit code."""
    command, rest = (argv[0], list(argv[1:])) if argv else ("", [])
    if command in ("help", "--help", "-h"):
        return _show_help(" ".join(rest), io)
    if command == "man" and not rest:
        return _show_help("man", io)
    if "--help" in rest or "-h" in rest:
        topic = f"eval {rest[0]}" if command == "eval" and not rest[0].startswith("-") else command
        return _show_help(topic, io)
    if command == "eval" and rest and rest[0] in ("compare", "inspect"):
        try:
            if rest[0] == "inspect":
                return inspect_evaluation(rest[1:], io)
            return asyncio.run(compare_providers(rest[1:], io))
        except Exception as error:
            io.err(f"urim eval {rest[0]}: {error}")
            return 1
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
        validate_outputs(args.out, [args.registry])
        registry = parse_registry(json.loads(io.read_text(args.registry)))
        generate = generate_providers_py if args.out.endswith(".py") else generate_providers_ts
        source = generate(registry, source=args.registry, import_from=args.import_from)
        io.publish({args.out: (source,)})
        io.out(f"wrote {args.out}{' (EXAMPLE DATA)' if registry['example'] else ''}")
        return 0
    except Exception as error:
        io.err(f"urim providers: {error}")
        return 1


def main(argv: Sequence[str] | None = None, io: CliIo | None = None) -> int:
    """Console entry point (``urim``)."""
    return run(sys.argv[1:] if argv is None else argv, io or FsIo())
