import asyncio
import copy
from dataclasses import replace

import pytest
from conftest import JEV, OPENAI, TRIAGE
from fake_systemone import FAKE_ENV, FAKE_SYSTEMONE

httpx = pytest.importorskip("httpx")

from urim import UrimError, create_client, tier  # noqa: E402
from urim.adapters import HttpAdapter, http_adapter, openai_decisions  # noqa: E402
from urim.testing import SendIO  # noqa: E402
from urim.types import WireReply, WireRequest  # noqa: E402

KEY = "synthetic-not-a-real-key"
SECOND = tier(
    provider=JEV.provider,
    model=JEV.model,
    version="1.13.0",
    camp=JEV.camp,
    question_types=JEV.question_types,
)
DECISION = replace(TRIAGE, tiers=(JEV, SECOND), failover_on=("provider_unavailable", "timeout"))
OK = {
    "model": "jev-1.13.0",
    "answers": {
        "page": {"type": "noul", "noul": 0.9},
        "team": {
            "type": "choice",
            "choice": "data",
            "confidence": 0.9,
            "probabilities": {
                "billing": 0.03,
                "platform": 0.03,
                "identity": 0.04,
                "data": 0.9,
            },
        },
    },
    "usage": {"input_tokens": 10, "output_tokens": 0},
}


@pytest.mark.parametrize(
    "exception,expected", [(httpx.ConnectError, "provider_unavailable"), (httpx.ReadTimeout, "timeout")]
)
def test_structured_transport_fallback(exception, expected):
    calls = []

    def handler(request):
        calls.append(request)
        if len(calls) == 1:
            raise exception("synthetic private transport message", request=request)
        return httpx.Response(200, json=copy.deepcopy(OK))

    async def go():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
            return await create_client(
                adapters=[http_adapter(FAKE_SYSTEMONE)],
                http=http,
                env={FAKE_ENV: KEY},
            ).decide(DECISION, {"report": "x"})

    r = asyncio.run(go())
    assert r.ok and len(calls) == 2
    assert [a.outcome for a in r.envelope.attempts] == [expected, "ok"]


def test_error_request_id_survives_fallback():
    class Adapter:
        provider = JEV.provider
        credential_env = None
        calls = 0

        async def send(self, req, io):
            self.calls += 1
            if self.calls == 1:
                raise UrimError("provider_unavailable", "synthetic failure", request_id="req_failed", status=503)
            return WireReply(200, {}, copy.deepcopy(OK), 1)

    r = asyncio.run(create_client(adapters=[Adapter()]).decide(DECISION, {"report": "x"}))
    assert r.ok and r.envelope.request_ids[JEV.id] == "req_failed"


@pytest.mark.parametrize(
    "exception,expected",
    [
        (httpx.ReadError, "provider_unavailable"),
        (httpx.WriteError, "provider_unavailable"),
        (httpx.CloseError, "provider_unavailable"),
        (httpx.RemoteProtocolError, "provider_unavailable"),
        (httpx.ConnectTimeout, "timeout"),
        (httpx.WriteTimeout, "timeout"),
        (httpx.PoolTimeout, "timeout"),
    ],
)
def test_known_classes_preserve_cause_and_unknown_response_metadata(exception, expected):
    cause = exception("synthetic private transport message")

    def handler(request):
        raise cause

    async def go():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
            return await create_client(
                adapters=[http_adapter(FAKE_SYSTEMONE)],
                http=http,
                env={FAKE_ENV: KEY},
            ).decide(replace(DECISION, failover_on=()), {"report": "x"})

    r = asyncio.run(go())
    assert not r.ok and r.error.type == expected and r.error.__cause__ is cause
    assert r.error.status is None and r.error.request_id is None and len(r.attempts) == 1
    assert "synthetic private" not in r.error.message


@pytest.mark.parametrize(
    "exception",
    [
        httpx.LocalProtocolError,
        httpx.UnsupportedProtocol,
        httpx.ProxyError,
        httpx.InvalidURL,
        TypeError,
        ValueError,
        RuntimeError,
    ],
)
def test_programming_and_unclassified_errors_remain_internal(exception):
    cause = exception("synthetic implementation defect")
    calls = []

    def handler(request):
        calls.append(request)
        raise cause

    async def go():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
            return await create_client(
                adapters=[http_adapter(FAKE_SYSTEMONE)],
                http=http,
                env={FAKE_ENV: KEY},
            ).decide(DECISION, {"report": "x"})

    r = asyncio.run(go())
    assert not r.ok and r.error.type == "internal" and r.error.__cause__ is cause and len(calls) == 1


class BodyFault:
    def __init__(self, status, cause):
        self.headers = {"X-Request-Id": "req_body", "Retry-After": "2"}
        self.status_code = status
        self.cause = cause

    @property
    def text(self):
        raise self.cause


REQ = WireRequest(JEV.id, JEV.camp, "/v1/systemone", FAKE_SYSTEMONE.url, {})
OBSERVED = replace(FAKE_SYSTEMONE, request_id_header="x-request-id")


@pytest.mark.parametrize(
    "status,expected",
    [(200, "provider_unavailable"), (401, "auth"), (429, "rate_limited"), (503, "provider_unavailable")],
)
def test_observed_body_fault_preserves_http_identity(status, expected):
    cause = httpx.ReadError("synthetic private cause")

    class PostOnly:
        async def post(self, *args, **kwargs):
            return BodyFault(status, cause)

    with pytest.raises(UrimError) as error:
        asyncio.run(http_adapter(OBSERVED).send(REQ, SendIO(KEY, asyncio.Event(), PostOnly())))
    e = error.value
    assert (e.type, e.status, e.request_id, e.retry_after_ms, e.__cause__) == (
        expected,
        status,
        "req_body",
        2000,
        cause,
    )


def test_observed_body_error_trace_and_shared_post_only_ownership():
    class PostOnly:
        calls = 0
        closes = 0

        async def post(self, *args, **kwargs):
            self.calls += 1
            if self.calls == 1:
                return BodyFault(503, httpx.ReadTimeout("synthetic private cause"))
            return httpx.Response(200, json=copy.deepcopy(OK))

        async def aclose(self):
            self.closes += 1

    shared = PostOnly()
    r = asyncio.run(
        create_client(
            adapters=[http_adapter(OBSERVED)],
            http=shared,
            env={FAKE_ENV: KEY},
        ).decide(DECISION, {"report": "x"})
    )
    assert r.ok and r.envelope.request_ids[JEV.id] == "req_body"
    assert r.envelope.attempts[0].outcome == "provider_unavailable" and shared.calls == 2 and shared.closes == 0
    # The four-argument public dataclass constructor still works without requiring a descriptor.
    assert (
        HttpAdapter(FAKE_SYSTEMONE.provider, FAKE_ENV, FAKE_SYSTEMONE.url, FAKE_SYSTEMONE.auth[0]).provider
        == JEV.provider
    )


@pytest.mark.parametrize("status,expected", [(401, "auth"), (429, "rate_limited"), (503, "provider_unavailable")])
@pytest.mark.parametrize("body", [b"", b"<html>upstream failure</html>"])
def test_empty_html_http_status_and_ids(status, expected, body):
    def handler(request):
        return httpx.Response(status, content=body, headers={"X-Request-Id": "req_http", "Retry-After": "2"})

    async def go():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
            return await create_client(
                adapters=[openai_decisions()],
                http=http,
                env={"OPENAI_API_KEY": KEY},
            ).decide(replace(TRIAGE, tiers=(OPENAI,), failover_on=()), {"report": "x"})

    r = asyncio.run(go())
    assert not r.ok and (r.error.type, r.error.status, r.error.request_id, r.error.retry_after_ms) == (
        expected,
        status,
        "req_http",
        2000,
    )


def test_pre_cancel_and_network_failure_cancellation_stop_dispatch():
    calls = []

    class PostOnly:
        async def post(self, *args, **kwargs):
            calls.append(args)
            raise AssertionError("should not run")

    event = asyncio.Event()
    event.set()
    with pytest.raises(UrimError) as error:
        asyncio.run(http_adapter(FAKE_SYSTEMONE).send(REQ, SendIO(KEY, event, PostOnly())))
    assert error.value.type == "cancelled" and not calls

    async def go():
        event = asyncio.Event()

        async def handler(request):
            calls.append(request)
            event.set()
            raise httpx.ConnectError("synthetic connection failure", request=request)

        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
            return await create_client(
                adapters=[http_adapter(FAKE_SYSTEMONE)],
                http=http,
                env={FAKE_ENV: KEY},
            ).decide(DECISION, {"report": "x"}, cancel=event)

    r = asyncio.run(go())
    assert not r.ok and r.error.type == "cancelled" and len(calls) == 1


def test_native_task_cancellation_is_not_an_outage():
    async def go():
        started = asyncio.Event()

        class PostOnly:
            async def post(self, *args, **kwargs):
                started.set()
                await asyncio.Event().wait()

        task = asyncio.create_task(http_adapter(FAKE_SYSTEMONE).send(REQ, SendIO(KEY, asyncio.Event(), PostOnly())))
        await started.wait()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

    asyncio.run(go())


def test_total_deadline_remains_spent_after_transport_fallback():
    third = replace(
        JEV,
        id=f"{JEV.provider}/unused-fixture@1",
        model="unused-fixture",
        version="1",
    )
    d = replace(DECISION, tiers=(JEV, SECOND, third))
    calls = []

    async def handler(request):
        calls.append(request)
        if len(calls) == 1:
            raise httpx.ConnectError("synthetic failure", request=request)
        await asyncio.Event().wait()

    async def go():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
            return await create_client(
                adapters=[http_adapter(FAKE_SYSTEMONE)],
                http=http,
                env={FAKE_ENV: KEY},
                now=lambda: 0,
            ).decide(d, {"report": "x"}, deadline_ms=5)

    r = asyncio.run(go())
    assert not r.ok and r.error.type == "all_tiers_failed" and len(calls) == 2
    assert [a.outcome for a in r.attempts] == ["provider_unavailable", "timeout", "timeout"]


def test_default_messages_and_settled_records_do_not_copy_transport_text():
    settled = []
    cause = httpx.ConnectError("synthetic private transport message")

    def handler(request):
        raise cause

    async def go():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
            return await create_client(
                adapters=[http_adapter(FAKE_SYSTEMONE)],
                http=http,
                env={FAKE_ENV: KEY},
                on_settled=settled.append,
            ).decide(replace(DECISION, failover_on=()), {"report": "x"})

    r = asyncio.run(go())
    assert not r.ok and r.error.__cause__ is cause
    assert "synthetic private" not in repr((r.error, r.error.message, r.attempts, settled))


def test_exhausted_fallback_keeps_terminal_cause():
    cause = httpx.ConnectError("synthetic private cause")
    calls = []

    def handler(request):
        calls.append(request)
        raise cause

    async def go():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
            return await create_client(
                adapters=[http_adapter(FAKE_SYSTEMONE)],
                http=http,
                env={FAKE_ENV: KEY},
            ).decide(DECISION, {"report": "x"})

    r = asyncio.run(go())
    assert not r.ok and r.error.type == "all_tiers_failed" and len(calls) == 2
    assert isinstance(r.error.__cause__, UrimError) and r.error.__cause__.type == "provider_unavailable"
    assert r.error.__cause__.__cause__ is cause


@pytest.mark.parametrize("status", [0, 600, 200.5])
def test_invalid_observed_metadata_stays_unknown(status):
    class PostOnly:
        async def post(self, *args, **kwargs):
            value = BodyFault(status, httpx.ReadError("synthetic fault"))
            value.headers = {}
            return value

    with pytest.raises(UrimError) as error:
        asyncio.run(http_adapter(FAKE_SYSTEMONE).send(REQ, SendIO(KEY, asyncio.Event(), PostOnly())))
    assert error.value.type == "provider_unavailable" and error.value.status is None


def test_adapter_hash_and_equality_keep_legacy_value_semantics():
    legacy = HttpAdapter(FAKE_SYSTEMONE.provider, FAKE_ENV, FAKE_SYSTEMONE.url, FAKE_SYSTEMONE.auth[0])
    factory = http_adapter(FAKE_SYSTEMONE)
    assert hash(factory) == hash(legacy)
    assert factory == legacy


def test_structured_tls_cause_is_not_provider_availability():
    import ssl

    tls = ssl.SSLCertVerificationError("synthetic certificate fault")
    middle = RuntimeError("transport wrapper")
    middle.__cause__ = tls
    cause = httpx.ConnectError("synthetic connection wrapper")
    cause.__cause__ = middle

    class PostOnly:
        async def post(self, *args, **kwargs):
            raise cause

    r = asyncio.run(
        create_client(
            adapters=[http_adapter(FAKE_SYSTEMONE)],
            http=PostOnly(),
            env={FAKE_ENV: KEY},
        ).decide(DECISION, {"report": "x"})
    )
    assert not r.ok and r.error.type == "internal" and r.error.__cause__ is cause
