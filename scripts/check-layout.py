"""Check the SDK's field layout using the Python and TypeScript parsers."""

import ast
import subprocess
import sys
from pathlib import Path


def fields(node):
    if isinstance(node, ast.Dict):
        return list(zip(node.keys, node.values, strict=True))
    if isinstance(node, ast.Call):
        name = getattr(node.func, "id", None) or getattr(node.func, "attr", "")
        if name[:1].isupper():
            return [(kw, kw.value) for kw in node.keywords if kw.arg is not None]
    return []


def main():
    root = Path(__file__).resolve().parents[1]
    output = subprocess.check_output(
        ["git", "ls-files", "-z", "--", "packages", "scripts"], cwd=root
    )
    paths = [Path(name) for name in output.decode().split("\0") if name]
    js = []
    errors = 0
    js_extensions = {".js", ".mjs", ".cjs", ".ts", ".mts", ".cts"}

    for path in paths:
        if path.suffix != ".py" and path.suffix not in js_extensions:
            continue
        content = (root / path).read_bytes()
        for number, line in enumerate(content.splitlines(), start=1):
            if line.endswith((b" ", b"\t")):
                print(f"{path}:{number}: remove trailing whitespace", file=sys.stderr)
                errors += 1

        if path.suffix in js_extensions:
            if path.as_posix() != "packages/urim-ts/src/providers.generated.ts":
                js.append(path)
        elif path.suffix == ".py":
            for node in ast.walk(ast.parse(content)):
                items = fields(node)
                if len(items) >= 3 and any(
                    previous.end_lineno == (key or value).lineno
                    for (_, previous), (key, value) in zip(items, items[1:])
                ):
                    print(
                        f"{path}:{node.lineno}: put each field on its own line",
                        file=sys.stderr,
                    )
                    errors += 1

    check = subprocess.run(["node", "packages/urim-ts/check-layout.mjs", *js], cwd=root)
    return int(bool(errors or check.returncode))


if __name__ == "__main__":
    sys.exit(main())
