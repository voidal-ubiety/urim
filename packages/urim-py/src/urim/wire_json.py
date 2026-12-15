"""Bounded JSON decoding and media-type validation for compiled transports."""

from __future__ import annotations

import json
import re
from typing import Any

MAX_RESPONSE_BYTES = 4 * 1024 * 1024
_MAX_DEPTH = 64


def is_json_media(value: str | None) -> bool:
    return (
        value is not None
        and re.fullmatch(
            r"application/(?:json|[!#$%&'*+.^_\x60|~0-9a-z-]+\+json)", value.split(";", 1)[0].strip(), re.I
        )
        is not None
    )


def _unique(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate JSON member")
        result[key] = value
    return result


def _constant(value: str) -> Any:
    raise ValueError("non-JSON constant")


def parse_json_body(data: bytes | bytearray, media: str | None) -> Any:
    if len(data) > MAX_RESPONSE_BYTES or not is_json_media(media):
        return None
    try:
        text = data.decode("utf-8", errors="strict")
        depth, quoted, escaped = 0, False, False
        for char in text:
            if quoted:
                if escaped:
                    escaped = False
                elif char == "\\":
                    escaped = True
                elif char == '"':
                    quoted = False
            elif char == '"':
                quoted = True
            elif char in "{[":
                depth += 1
                if depth > _MAX_DEPTH:
                    return None
            elif char in "}]":
                depth -= 1
        return json.loads(text, object_pairs_hook=_unique, parse_constant=_constant)
    except (ValueError, UnicodeError, RecursionError):
        return None
