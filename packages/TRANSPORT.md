# Transport errors and configured fallback

HTTP adapters remain opt-in. The client calls providers directly using the consumer's credentials;
private databases/caches are not on that path. Adapters make one request per client attempt and add
no retry loop or backoff sleep. Existing `failover.on` / `failover_on` selects which typed failures
may advance to another tier. If a category is not configured, the call stops with that error.

Known network failures now produce `provider_unavailable`; known transport timeouts produce
`timeout`, with the original exception retained as the error cause. Existing attempt history records
safe outcome categories, not raw transport/request objects. A successful fallback retains request IDs
that were actually observed on typed failed attempts as well as ordinary HTTP replies.

## Conservative classification

| Boundary | Classified failures |
| --- | --- |
| Node/fetch | Structured `ECONNREFUSED`, `ECONNRESET`, `EPIPE`, `ENOTFOUND`, `EAI_AGAIN`, `ENETUNREACH`, `EHOSTUNREACH`, `UND_ERR_SOCKET`, `UND_ERR_RES_CONTENT_LENGTH_MISMATCH` → `provider_unavailable`. |
| Node/fetch timeout | `ETIMEDOUT`, `UND_ERR_CONNECT_TIMEOUT`, `UND_ERR_HEADERS_TIMEOUT`, `UND_ERR_BODY_TIMEOUT`, or an actual unsignalled `DOMException` named `TimeoutError` → `timeout`. |
| HTTPX | `NetworkError` and `RemoteProtocolError` → `provider_unavailable`; `TimeoutException` (including pool/connect/read/write timeouts) → `timeout`. |

HTTPX mappings exclude identifiable TLS failures in a bounded exception-cause/context chain.
Cycles or excessive chains remain unclassified; wrapped certificate failures must not look like
ordinary connection outages. See [HTTPX SSL behavior](https://www.python-httpx.org/advanced/ssl/).

These are Urim's explicit mappings, checked against [Node system errors](https://nodejs.org/api/errors.html#common-system-errors),
[Undici error identifiers](https://github.com/nodejs/undici/blob/v8.3.0/docs/docs/api/Errors.md) and
[HTTPX's exception hierarchy](https://www.python-httpx.org/exceptions/) on2026-11-15.
They are not an exhaustive cross-runtime transport taxonomy or evidence that a particular provider
is down. The Node adapter reads own data codes from the error or one immediate `TypeError.cause`;
it does not invoke code getters or recursively traverse arbitrary cause graphs.

Uncoded `TypeError`, unknown error codes, TLS/configuration failures, local protocol errors and
closed/destroyed client misuse are not guessed into availability categories. An unknown exception
still becomes `internal` through the existing client boundary, with its original cause. Error-message
text is never used as a network classifier. This includes ambiguous browser fetch/CORS failures;
a custom adapter can supply a justified typed `UrimError` when it has stronger transport evidence.
Serialization failures are outside the transport classifier. HTTPX remains optional and importing
the adapter module does not import it or create a client. Caller-supplied HTTP clients stay caller-owned.

## HTTP metadata and cancellation

Empty or HTML HTTP error bodies retain the existing status-based category, status, documented
request ID and Retry-After information. A known body-read failure after a non-2xx response has been
observed keeps that HTTP category; an unread body cannot supply a more specific native error code.
A failed transfer of a 2xx body produces an error, never an invented successful model result.

Only observed metadata are retained. V1 HTTPX's buffered `post` may fail before returning a response
object to Urim; that failure has no fabricated HTTP status or response request ID. Native reply parsing,
size/content-type/duplicate-key policy for compiled requests is described below.

Caller cancellation observed by the adapter takes precedence over transport classification and a
pre-cancelled send performs no I/O. Python task cancellation propagates as `CancelledError`. The
client's existing total deadline spans all tiers: an adapter timeout can fall back while time remains,
but an exhausted total deadline never grants another request. Retry-After remains milliseconds of
information for the caller; Urim does not sleep on it or reset the deadline.

New typed messages and settled telemetry do not copy exception text, request URLs, credentials or
HTTPX request headers. Original causes are inspection objects and may contain sensitive transport
state; they are not a sanitized logging format. Urim does not automatically log them.

An interrupted transfer does not prove the provider did not process or bill the request. Configured
fallback can incur another call; these changes provide no exactly-once, refund or shared-cost guarantee.
Offline mocked checks establish the selected mappings and control flow, not live availability or
semantic model accuracy. The compiled send path forwards the reviewed feature headers and exact
compiled body; legacy `send` keeps its original behavior.

## Compiled wire policy

Both SDKs write the members of a System One choice's `criteria` object in the option declaration
order, including IDs such as `"10", "2", "1"`. JSON defines objects as unordered, so a provider may
enumerate their members in a different order. Urim matches returned probabilities by option ID.
Decisions sends an ordered `choices` array. Review and regenerate locks that pin an older
System One HTTP adapter when upgrading.

The compiled-send path accepts UTF-8
JSON under `application/json` or an `application/*+json` media type, with parameters permitted.
Missing/other media types, malformed UTF-8/JSON, duplicate decoded object-member names (including
escaped equivalents), more than 64 nested containers, or more than **4 MiB (4,194,304 decoded
body bytes)** are invalid. These are Urim safety choices, not provider limits. Other encodings/BOM
are not repaired. Duplicate detection includes otherwise unused metadata. Names repeated in separate
objects remain valid; opaque names retain their exact decoded identity.

Standard fetch and [HTTPX streaming](https://www.python-httpx.org/async/#streaming-responses) count
actual decoded bytes and stop/close on rejection; Content-Length is not trusted as an acceptance
oracle. Accumulation is bounded, with a separate nesting check before full parsing. This does not
bound allocations inside an upstream decompressor, transport or arbitrary caller implementation.
Python custom post-only shims remain compatible but are validated after their own buffering;
they have no pre-buffer memory guarantee. Caller-owned clients stay open; each response is closed.

Invalid 2xx bodies yield `nonconformant_response`. Non-2xx status classification and observed request
IDs/Retry-After remain available even if a body cannot be trusted or is stopped early; invalid bodies
cannot supply a native error code. Cancellation and configured deadline rules still govern started
attempts. No retry, fallback, refund or production bill guarantee follows from rejecting a body.

[RFC 8259](https://www.rfc-editor.org/rfc/rfc8259) supplies JSON syntax/UTF-8 context; unique members,
media acceptance, depth and byte ceilings are this client's explicit policy. The
[conformance drivers](conformance/README.md) exercise actual HTTP boundaries in both ports and
installed package exports using synthetic transports.
