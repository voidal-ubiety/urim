"""A: real HTTP adapters over httpx (opt-in: ``from urim.adapters import typesafe_jev, openai_decisions``).

The client hands the adapter a credential for one request. The adapter uses it in the authorization
header. Pass an ``httpx.AsyncClient`` to share a connection pool or inject a mock transport.
The adapter opens a client per send when no client is supplied.
Requires the optional extra: ``pip install urim[httpx]``. Mirrors urim-ts src/adapters/index.ts.
"""

from __future__ import annotations

import asyncio
import json
import re
import time
from collections.abc import Awaitable, Callable, Mapping
from contextlib import suppress
from dataclasses import dataclass, field, replace
from typing import Any, Literal, TypedDict
from urllib.parse import urlsplit

from .canonical import canonicalize, sha256
from .classify import classify_vendor_reply
from .decision_types import CompiledRequest
from .descriptors import (
    DESCRIPTORS,
    GENERIC_ERRORS,
    MICROSOFT_DECISIONS_PATH,
    AuthSpec,
    Descriptor,
    Provider,
    cloudflare_clef_endpoint,
    header,
    inactive_model_reason,
    is_cloudflare_clef_scope,
    is_fastino_glide_scope,
    is_gemini_decisions_scope,
    is_microsoft_decisions_scope,
    microsoft_decisions_endpoint,
)
from .errors import ErrorType, UrimError
from .jsonfmt import stringify
from .lock import descriptor_content_hash
from .recorded_transport import RecordedTransport
from .testing import SendIO
from .types import WireReply, WireRequest
from .wire_json import MAX_RESPONSE_BYTES, is_json_media, parse_json_body


def _reject_constant(name: str) -> Any:
    raise ValueError(name)  # NaN/Infinity are not JSON (JSON.parse rejects them too)


def _read_body(text: str) -> Any:
    try:
        return json.loads(text, parse_constant=_reject_constant)
    except ValueError:
        return text  # non-JSON -> the decoder reports nonconformant_response


def _transport_type(cause: Exception) -> ErrorType | None:
    # Preserve optional imports/custom post-only shims; never classify broad RequestError/TransportError.
    try:
        import ssl

        import httpx
    except ImportError:
        return None
    # TLS failures may be wrapped by httpcore and then HTTPX; inspect types, never message text.
    current: BaseException | None = cause
    seen: set[int] = set()
    for _ in range(8):
        if current is None:
            break
        if id(current) in seen or isinstance(current, ssl.SSLError):
            return None
        seen.add(id(current))
        current = current.__cause__ or current.__context__
    else:
        return None  # uncertain/cyclic/excessive chains cannot justify availability fallback
    if isinstance(cause, httpx.TimeoutException):
        return "timeout"
    if isinstance(cause, (httpx.NetworkError, httpx.RemoteProtocolError)):
        return "provider_unavailable"
    return None


@dataclass(frozen=True)
class HttpAdapter:
    provider: str
    credential_env: str
    _url: str
    _auth: AuthSpec
    _descriptor: Descriptor | None = field(
        default=None,
        repr=False,
        compare=False,
    )

    @property
    def revision(self) -> str:
        d = self._descriptor or Descriptor(self.provider, "systemone", self._url, (self._auth,), GENERIC_ERRORS)
        # Include effective auth/URL too, including legacy direct construction with custom options.
        from dataclasses import replace

        effective = (
            d
            if d.provider == self.provider and d.url == self._url and d.auth and d.auth[0] == self._auth
            else replace(
                d,
                provider=self.provider,
                url=self._url,
                auth=(self._auth,),
            )
        )
        revision = 3 if effective.camp == "systemone" else 2
        return f"urim/http-{revision}/" + descriptor_content_hash(effective)

    async def send(self, req: WireRequest, io: SendIO) -> WireReply:
        return await self._send(req, io)

    async def send_compiled(self, compiled: CompiledRequest, io: SendIO) -> WireReply:
        w = compiled.wire
        return await self._send(
            WireRequest(
                tier_id=w.tier_id,
                camp=w.camp,
                path=w.path,
                url=w.url,
                body=w.body,
            ),
            io,
            dict(w.headers),
        )

    async def _send(self, req: WireRequest, io: SendIO, extra: dict[str, str] | None = None) -> WireReply:
        if io.cancel is not None and io.cancel.is_set():
            raise UrimError("cancelled", "aborted before send", tier=req.tier_id)
        if type(io.http) is not RecordedTransport and isinstance(req.body, Mapping):
            model = req.body.get("model")
            if isinstance(model, str) and (reason := inactive_model_reason(self.provider, model)):
                raise UrimError("invalid_definition", reason, tier=req.tier_id)
        if io.credential == "":
            raise UrimError("auth", f"missing credential: set {self.credential_env}", tier=req.tier_id)
        if (
            not isinstance(io.credential, str)
            or io.credential.strip() != io.credential
            or not (io.credential.isascii() and io.credential.isprintable())
        ):
            raise UrimError(
                "auth", f"invalid credential: check the provider override or {self.credential_env}", tier=req.tier_id
            )
        value = io.credential if self._auth.scheme is None else f"{self._auth.scheme} {io.credential}"
        headers = {
            **(extra or {}),
            "content-type": "application/json",
            self._auth.header: value,
        }
        content = stringify(req.body).encode("utf-8")
        started = time.monotonic()

        async def post(http: Any) -> WireReply:
            res = None
            try:
                if extra is not None and callable(getattr(http, "stream", None)):
                    async with http.stream(
                        "POST",
                        req.url,
                        content=content,
                        headers=headers,
                        follow_redirects=False,
                    ) as response:
                        res = response
                        body = None
                        if is_json_media(res.headers.get("content-type")):
                            data = bytearray()
                            async for chunk in res.aiter_bytes():
                                if io.cancel is not None and io.cancel.is_set():
                                    raise UrimError("cancelled", "transport cancelled", tier=req.tier_id)
                                if len(chunk) > MAX_RESPONSE_BYTES - len(data):
                                    break
                                data.extend(chunk)
                            else:
                                body = parse_json_body(data, res.headers.get("content-type"))
                        if io.cancel is not None and io.cancel.is_set():
                            raise UrimError("cancelled", "transport cancelled", tier=req.tier_id)
                        return WireReply(
                            res.status_code,
                            {k.lower(): v for k, v in res.headers.items()},
                            body,
                            (time.monotonic() - started) * 1000,
                        )
                res = await http.post(
                    req.url,
                    content=content,
                    headers=headers,
                    **({"follow_redirects": False} if extra is not None else {}),
                )
                text = res.text
                if io.cancel is not None and io.cancel.is_set():
                    raise UrimError("cancelled", "transport cancelled", tier=req.tier_id)
            except Exception as cause:
                # CancelledError is a BaseException and propagates; caller event wins ordinary errors.
                kind: ErrorType | None = (
                    "cancelled" if io.cancel is not None and io.cancel.is_set() else _transport_type(cause)
                )
                if kind is None:
                    raise
                observed_headers = {} if res is None else {k.lower(): v for k, v in res.headers.items()}
                raw_status = None if res is None else res.status_code
                status = raw_status if type(raw_status) is int and 100 <= raw_status <= 599 else None
                d = self._descriptor or Descriptor(self.provider, req.camp, self._url, (self._auth,), GENERIC_ERRORS)
                observed = (
                    None if status is None else classify_vendor_reply(d, WireReply(status, observed_headers, None, 0))
                )
                if kind != "cancelled" and observed is not None and observed.type is not None:
                    kind = observed.type
                rid = None if d.request_id_header is None else header(observed_headers, d.request_id_header)
                raise UrimError(
                    kind,
                    "transport cancelled" if kind == "cancelled" else "transport failed while sending or receiving",
                    tier=req.tier_id,
                    status=status,
                    request_id=rid,
                    retry_after_ms=None if observed is None else observed.retry_after_ms,
                    cause=cause,
                ) from cause
            # Post-only shims have already buffered; validation cannot bound their I/O allocation.
            body = (
                _read_body(text)
                if extra is None
                else parse_json_body(
                    res.content if hasattr(res, "content") else text.encode("utf-8"), res.headers.get("content-type")
                )
            )
            return WireReply(
                res.status_code,
                {k.lower(): v for k, v in res.headers.items()},
                body,
                (time.monotonic() - started) * 1000,
            )

        if io.http is not None:
            return await post(io.http)
        import httpx  # optional extra, imported only when a real send happens

        async with httpx.AsyncClient() as http:
            return await post(http)


def http_adapter(d: Descriptor) -> HttpAdapter:
    """One adapter per descriptor whose URL needs no caller-supplied placeholders."""
    if not d.auth or "{" in d.url:
        raise UrimError(
            "invalid_definition", f"{d.provider}: descriptor needs URL/auth options this slice does not support"
        )
    return HttpAdapter(d.provider, d.auth[0].env, d.url, d.auth[0], d)


def typesafe_jev() -> HttpAdapter:
    """TypeSafe Jev, systemone camp. Bearer TYPESAFE_API_KEY -> the descriptor URL."""
    return http_adapter(DESCRIPTORS["typesafe"])


def openai_decisions() -> HttpAdapter:
    """OpenAI, decisions camp. Bearer OPENAI_API_KEY -> the descriptor URL."""
    return http_adapter(DESCRIPTORS["openai"])


@dataclass(frozen=True)
class GeminiDecisionsAdapter:
    _transport: HttpAdapter
    provider: Literal["google"] = field(default="google", init=False)
    credential_env: str = field(default="GOOGLE_API_KEY", init=False)
    fallback_credential_env: str = field(default="GEMINI_API_KEY", init=False)

    @property
    def revision(self) -> str:
        return self._transport.revision + "/gemini-json-text-1"

    async def send_compiled(self, compiled: CompiledRequest, io: SendIO) -> WireReply:
        if (
            not is_gemini_decisions_scope(
                self.provider, compiled.request.model, compiled.wire.url, compiled.api_version
            )
            or compiled.request.family != "systemone"
        ):
            raise UrimError(
                "invalid_definition",
                "routing target differs from the scoped Gemini Decisions API",
                tier=compiled.wire.tier_id,
            )
        return await self._transport.send_compiled(compiled, io)


def gemini_decisions(*, input_mode: Literal["json-text"]) -> GeminiDecisionsAdapter:
    """Opt in to the Gemini Decisions profile that serializes JSON object state as text."""
    if input_mode != "json-text":
        raise UrimError("invalid_definition", "Gemini Decisions requires explicit JSON text input")
    return GeminiDecisionsAdapter(http_adapter(DESCRIPTORS["google"]))


def _scoped_system_one_body(body: Any, model: str) -> bool:
    return (
        isinstance(body, Mapping)
        and body.get("model") == model
        and isinstance(body.get("state"), Mapping)
        and isinstance(body.get("questions"), Mapping)
        and len(body) == 3
    )


@dataclass(frozen=True)
class FastinoGlideAdapter:
    _transport: HttpAdapter
    provider: Literal["fastino"] = field(default="fastino", init=False)
    credential_env: str = field(default="FASTINO_API_KEY", init=False)

    @property
    def revision(self) -> str:
        return self._transport.revision + "/glide-choice-1"

    async def send_compiled(self, compiled: CompiledRequest, io: SendIO) -> WireReply:
        request, wire = compiled.request, compiled.wire
        if (
            wire.path != "/v1/systemone"
            or wire.camp != "systemone"
            or request.family != "systemone"
            or not is_fastino_glide_scope(
                request.model, wire.url, compiled.api_version, wire.headers, request.questions
            )
            or not _scoped_system_one_body(wire.body, request.model)
        ):
            raise UrimError("invalid_definition", "Expected a hosted Fastino GLiDE Choice request", tier=wire.tier_id)
        questions = wire.body["questions"]
        native = questions.get(request.questions[0].id)
        if len(questions) != 1 or not isinstance(native, Mapping) or native.get("type") != "choice":
            raise UrimError("invalid_definition", "Expected one GLiDE Choice question", tier=wire.tier_id)
        return await self._transport.send_compiled(compiled, io)


def fastino_glide() -> FastinoGlideAdapter:
    """Opt in to hosted GLiDE for a single text Choice."""
    return FastinoGlideAdapter(http_adapter(DESCRIPTORS[Provider.FASTINO]))


@dataclass(frozen=True)
class CloudflareClefAdapter:
    endpoint: str
    _transport: HttpAdapter
    provider: Literal["cloudflare"] = field(default="cloudflare", init=False)
    credential_env: str = field(default="CLOUDFLARE_AUTH_TOKEN", init=False)

    @property
    def revision(self) -> str:
        return self._transport.revision + "/clef-flash-rest-1"

    async def send_compiled(self, compiled: CompiledRequest, io: SendIO) -> WireReply:
        request, wire = compiled.request, compiled.wire
        if (
            wire.url != self.endpoint
            or wire.path != urlsplit(self.endpoint).path
            or wire.camp != "systemone"
            or request.family != "systemone"
            or not is_cloudflare_clef_scope(self.provider, request.model, wire.url, compiled.api_version)
            or wire.headers
        ):
            raise UrimError(
                "invalid_definition",
                "routing target differs from the scoped Cloudflare Clef Flash REST API",
                tier=wire.tier_id,
            )
        if not _scoped_system_one_body(wire.body, request.model):
            raise UrimError(
                "invalid_definition",
                "Cloudflare Clef Flash requires a matching model and a JSON decision body",
                tier=wire.tier_id,
            )
        return await self._transport.send_compiled(compiled, io)


def cloudflare_clef(*, account_id: str) -> CloudflareClefAdapter:
    """Use the account-scoped Workers AI REST endpoint for Clef Flash JSON decisions."""
    endpoint = cloudflare_clef_endpoint(account_id)
    if endpoint is None:
        raise UrimError("invalid_definition", "Cloudflare requires a 32-character lowercase hexadecimal account ID")
    return CloudflareClefAdapter(endpoint, http_adapter(replace(DESCRIPTORS["cloudflare"], url=endpoint)))


MicrosoftTokenSource = Callable[[str, asyncio.Event], Awaitable[str]]
_MICROSOFT_TOKEN_SCOPE = "https://cognitiveservices.azure.com/.default"


@dataclass(frozen=True)
class MicrosoftDecisionsAdapter:
    endpoint: str
    _deployment: str
    _transport: HttpAdapter
    _get_token: MicrosoftTokenSource | None = field(repr=False)
    provider: Literal["microsoft"] = field(default="microsoft", init=False)

    @property
    def credential_env(self) -> str | None:
        return self._transport.credential_env if self._get_token is None else None

    @property
    def revision(self) -> str:
        scope = {"deployment": self._deployment, "refresh": self._get_token is not None}
        return self._transport.revision + "/foundry-1/" + sha256(canonicalize(scope))

    async def send_compiled(self, compiled: CompiledRequest, io: SendIO) -> WireReply:
        request, wire = compiled.request, compiled.wire
        if (
            wire.url != self.endpoint
            or wire.path != MICROSOFT_DECISIONS_PATH
            or wire.camp != "systemone"
            or request.family != "systemone"
            or request.model != self._deployment
            or not is_microsoft_decisions_scope(self.provider, wire.url, compiled.api_version)
            or wire.headers
            or not _scoped_system_one_body(wire.body, self._deployment)
        ):
            raise UrimError(
                "invalid_definition",
                "routing target differs from the scoped Microsoft Foundry deployment",
                tier=wire.tier_id,
            )
        if io.cancel.is_set():
            raise UrimError("cancelled", "aborted before send", tier=wire.tier_id)
        if self._get_token is None or io.credential_override:
            return await self._transport.send_compiled(compiled, io)

        try:
            token = await self._get_token(_MICROSOFT_TOKEN_SCOPE, io.cancel)
        except Exception:
            raise UrimError("auth", "Microsoft Entra token acquisition failed", tier=wire.tier_id) from None
        return await self._transport.send_compiled(compiled, replace(io, credential=token))


def microsoft_decisions(
    *,
    resource_endpoint: str,
    deployment: str,
    auth: Literal["api-key", "entra"] = "api-key",
    get_token: MicrosoftTokenSource | None = None,
) -> MicrosoftDecisionsAdapter:
    """Send text and JSON decisions to an existing Microsoft-Decision-1.1 deployment."""
    endpoint = microsoft_decisions_endpoint(resource_endpoint)
    descriptor = DESCRIPTORS["microsoft"]
    header_name = "api-key" if auth == "api-key" else "authorization"
    credential = next((spec for spec in descriptor.auth if spec.header == header_name), None)
    if (
        endpoint is None
        or not isinstance(deployment, str)
        or re.fullmatch(r"[A-Za-z0-9_.-]+", deployment) is None
        or auth not in ("api-key", "entra")
        or credential is None
        or (get_token is not None and (auth != "entra" or not callable(get_token)))
    ):
        raise UrimError(
            "invalid_definition",
            "Microsoft Decisions requires a direct Foundry resource, deployment and valid auth mode",
        )
    transport = http_adapter(
        replace(
            descriptor,
            url=endpoint,
            auth=(credential,),
            request_id_header="apim-request-id",
        )
    )
    return MicrosoftDecisionsAdapter(endpoint, deployment, transport, get_token)


class SageMakerInvokeInput(TypedDict):
    EndpointName: str
    ContentType: Literal["application/json"]
    Accept: Literal["application/json"]
    Body: bytes


_AWS_AUTH_ERRORS = frozenset(
    {
        "AccessDenied",
        "AccessDeniedException",
        "CredentialsProviderError",
        "ExpiredToken",
        "ExpiredTokenException",
        "IncompleteSignature",
        "InvalidClientTokenId",
        "InvalidSignatureException",
        "NoCredentialsError",
        "PartialCredentialsError",
        "UnrecognizedClientException",
    }
)
_AWS_TIMEOUT_ERRORS = frozenset(
    {"ConnectTimeoutError", "ReadTimeoutError", "RequestTimeout", "RequestTimeoutException", "TimeoutError"}
)
_MAX_SAGEMAKER_REQUEST_BYTES = 6_291_456


def _aws_metadata(value: Any) -> tuple[int | None, str | None]:
    if not isinstance(value, Mapping):
        return None, None
    status, request_id = value.get("HTTPStatusCode"), value.get("RequestId")
    return (
        status if type(status) is int and 100 <= status <= 599 else None,
        request_id if isinstance(request_id, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,128}", request_id) else None,
    )


def _sagemaker_error(cause: Exception, tier: str, *, request_id: str | None = None) -> UrimError:
    response = getattr(cause, "response", None)
    data = response if isinstance(response, Mapping) else {}
    status, error_request_id = _aws_metadata(data.get("ResponseMetadata"))
    detail = data.get("Error")
    name_value = detail.get("Code") if isinstance(detail, Mapping) else None
    name = name_value if isinstance(name_value, str) else type(cause).__name__
    original = data.get("OriginalStatusCode")
    inner_status = original if name == "ModelError" and type(original) is int and 400 <= original <= 599 else None
    code = inner_status if inner_status is not None else status
    error: ErrorType = "internal"
    if name in _AWS_AUTH_ERRORS or code in (401, 403):
        error = "auth"
    elif code in (408, 504) or name in _AWS_TIMEOUT_ERRORS:
        error = "timeout"
    elif name == "ModelNotReadyException" or (code is not None and code >= 500):
        error = "provider_unavailable"
    elif code == 429:
        error = "rate_limited"
    elif code is not None and code >= 400:
        error = "invalid_request"
    message = (
        f"SageMaker model returned HTTP {inner_status}"
        if inner_status is not None
        else "SageMaker runtime invocation failed"
    )
    return UrimError(
        error,
        message,
        tier=tier,
        status=status,
        request_id=error_request_id or request_id,
    )


def _read_sagemaker_body(stream: Any, media: str | None) -> Any:
    if not callable(getattr(stream, "read", None)) or not callable(getattr(stream, "close", None)):
        return None
    try:
        if not is_json_media(media):
            return None
        data = bytearray()
        while chunk := stream.read(min(65536, MAX_RESPONSE_BYTES - len(data) + 1)):
            if not isinstance(chunk, bytes) or len(chunk) > MAX_RESPONSE_BYTES - len(data):
                return None
            data.extend(chunk)
        return parse_json_body(data, media)
    finally:
        with suppress(Exception):
            stream.close()


@dataclass(frozen=True)
class SageMakerDeciderAdapter:
    endpoint: str
    revision: str
    _region: str
    _endpoint_name: str
    _invoke_endpoint: Callable[[SageMakerInvokeInput, str], Mapping[str, Any]] = field(repr=False)
    provider: Literal["aws"] = field(default="aws", init=False)
    credential_env: None = field(default=None, init=False)

    async def send_compiled(self, compiled: CompiledRequest, io: SendIO) -> WireReply:
        wire, request = compiled.wire, compiled.request
        if (
            wire.url != self.endpoint
            or request.family != "systemone"
            or compiled.api_version is not None
            or wire.headers
        ):
            raise UrimError(
                "invalid_definition", "routing target differs from the scoped SageMaker invocation", tier=wire.tier_id
            )
        if io.cancel is not None and io.cancel.is_set():
            raise UrimError("cancelled", "SageMaker invocation cancelled", tier=wire.tier_id)
        body = wire.body
        content = stringify({"state": body["state"], "questions": body["questions"]}).encode()
        if len(content) > _MAX_SAGEMAKER_REQUEST_BYTES:
            raise UrimError("invalid_input", "SageMaker request exceeds the runtime body limit", tier=wire.tier_id)
        invocation: SageMakerInvokeInput = {
            "EndpointName": self._endpoint_name,
            "Body": content,
            "ContentType": "application/json",
            "Accept": "application/json",
        }
        started = time.monotonic()

        def invoke() -> WireReply:
            request_id = None
            try:
                response = self._invoke_endpoint(invocation, self._region)
                if not isinstance(response, Mapping):
                    return WireReply(200, {}, None, (time.monotonic() - started) * 1000)
                status, request_id = _aws_metadata(response.get("ResponseMetadata"))
                media = response.get("ContentType")
                parsed = _read_sagemaker_body(response.get("Body"), media if isinstance(media, str) else None)
            except Exception as cause:
                raise _sagemaker_error(cause, wire.tier_id, request_id=request_id) from None
            if isinstance(parsed, Mapping) and parsed.get("model") != request.model:
                parsed = None
            headers = {} if request_id is None else {"x-amzn-requestid": request_id}
            return WireReply(status or 200, headers, parsed, (time.monotonic() - started) * 1000)

        return await asyncio.to_thread(invoke)


def sagemaker_decider(
    *,
    region: str,
    endpoint_name: str,
    deployment_id: str,
    invoke_endpoint: Callable[[SageMakerInvokeInput, str], Mapping[str, Any]],
) -> SageMakerDeciderAdapter:
    """Use an existing AWS Runtime client; the caller's AWS SDK resolves credentials and signs requests."""
    if (
        not isinstance(region, str)
        or not re.fullmatch(r"[a-z]{2}(?:-[a-z0-9]+)+-[1-9][0-9]*", region)
        or not isinstance(endpoint_name, str)
        or len(endpoint_name) > 63
        or not re.fullmatch(r"[A-Za-z0-9](?:-*[A-Za-z0-9])*", endpoint_name)
        or not isinstance(deployment_id, str)
        or not deployment_id.strip()
        or len(deployment_id) > 256
        or not callable(invoke_endpoint)
    ):
        raise UrimError(
            "invalid_definition", "SageMaker requires a region, endpoint name, deployment ID and runtime invocation"
        )
    domain = "amazonaws.com.cn" if region.startswith("cn-") else "amazonaws.com"
    endpoint = f"https://runtime.sagemaker.{region}.{domain}/endpoints/{endpoint_name}/invocations"
    binding = canonicalize([region, endpoint_name, deployment_id])
    return SageMakerDeciderAdapter(
        endpoint, f"urim/sagemaker-1/{sha256(binding)}", region, endpoint_name, invoke_endpoint
    )
