"""In-memory comparison transport. Historical selectors can only replay stored responses."""

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass
from typing import Any

from .jsonfmt import stringify

BODYLESS_STATUSES = frozenset({204, 205, 304})


@dataclass(frozen=True)
class Recording:
    status_code: int
    body: object
    elapsed_ms: float | None

    @property
    def headers(self) -> dict[str, str]:
        return {"content-type": "application/json"}

    async def aiter_bytes(self) -> AsyncIterator[bytes]:
        if self.status_code not in BODYLESS_STATUSES:
            yield stringify(self.body).encode("utf-8")


class RecordedTransport:
    def __init__(self, recording: Recording | None) -> None:
        self._recording = recording
        self.calls = 0
        self.elapsed_ms = None if recording is None else recording.elapsed_ms

    @asynccontextmanager
    async def stream(self, method: str, url: str, **kwargs: Any) -> AsyncIterator[Recording]:
        if self._recording is None:
            raise RuntimeError("missing recording reached transport")
        self.calls += 1
        yield self._recording
