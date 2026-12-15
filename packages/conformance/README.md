# Mocked POC client conformance

The Node and Python drivers run the same independently specified expectations against source or
installed SDK exports. They make no network requests. The historical
[51-case corpus](../contracts/poc-1/cases.json) stays unchanged; its native bodies reach the actual
compiled HTTP adapter and registered policy client, not only a fabricated decoded-body API.

The additional [wire cases](wire-cases.json) cover media types, strict UTF-8, duplicate decoded
member names, chunked reads, exact/over byte and nesting limits, inaccurate Content-Length,
HTTP error metadata, interrupted transfers and cancellation in both endpoint families.
[Chain cases](chains.json) cover each configurable technical fallback category and quality routing,
stop/exhaustion, budget reservations/unknowns, original deadlines, cancellation, explicit unsupported
skips and registered policy/deadline changes. Sentinel checks exercise both default-disabled
behavior and enabled-but-unavailable quality metrics. These are synthetic inputs; the sentinel
extension is never enabled on a shipped descriptor.

[Client-stage error expectations](client-errors.json) explicitly distinguish the original compiler
oracle from the earlier client input boundary: an unsafe state integer is `invalid_input` at that
boundary. This is a documented stage difference, not a reason to change the historical corpus.
Raw-on/off projections, probability boundaries, ordinal expectation versus mode, numeric-looking
order, partial/refusal and unknown model identity come from the original corpus.

The repeated `support.triage` scenarios run through the public client and injected HTTP. They
verify two separate sends for identical sequential calls, two for concurrent calls, and a single
invocation with an HTTP 529 followed by an OpenAI fallback. A subsequent successful invocation
has a fresh one-attempt trace. The fixed replies and registered lock make the behavior comparable
across both installed ports.

The [built-in provider controls](built-in-providers.json) replay selected POC vectors and both
choice-order cases through the public ordered client using the default adapters, published
endpoints, and fake environment keys. They check Jev's separate binary criteria, the OpenAI
predicate and its preflight rejection of separate criteria, ordered levels and choices, reply
mapping, refusals, and missing required confidence. The requested and reported model values are
mock controls. The fixture's capability bounds are test inputs.

The [Liquid d1.2 fixtures](liquid-d12.json) use the published Noul reply, the published
five-option answer fragment, and synthetic HTTP replies for ordered score and three-provider
triage. The triage request is pinned by SHA-256 and checked for option order on the wire. The
published score and mixed-choice probabilities total 0.9999 and 1.005 respectively. Both ports
reject those illustrative distributions under the existing portable-envelope tolerance. Live
precision, serving revision, and provider-specific error bodies require native evidence.

The [model lifecycle cases](model-lifecycle.json) pin direct selector discovery, historical
adapter revisions and zero-send checks for explicit targets, defaults and fallbacks. The
[Liquid System One](https://docs.liquid.ai/lfm/models/d1) cases use synthetic text, PNG and
JPEG choice requests for each eligible selector. The image samples only exercise signatures
and transport placement. No live result or account entitlement is implied.

Review the [Jev models](../contracts/poc-1/README.md#jev-image-input),
[OpenAI Decisions guide](https://developers.openai.com/api/docs/guides/decisions),
[Liquid lifecycle notices](https://docs.liquid.ai/lfm/help/deprecations) and
[Perplexity previous versions](https://docs.perplexity.ai/docs/decisions/decisions#previous-versions)
before changing the snapshot. The Liquid ultra hold is separate from vendor deprecations.

The [Perplexity Decider fixture](perplexity-decider.json) checks ungrounded System One requests
sent to `/v1/decisions`. Synthetic replies exercise named result correlation, score values,
metadata validation, error routing, and model identity. An alias echo or a different reported
model leaves the serving revision unresolved. Locate and web grounding are rejected at setup.

The [Fastino GLiDE fixture](fastino-glide.json) uses a scripted [hosted Choice](https://docs.fastino.ai/concepts/glide-choice).
The [TypeScript](fastino-glide.mts) and [Python](fastino_glide.py) consumers use explicit adapters.
They check the duplicate charge, ordered option probabilities, native margin, reported engine,
credential header, terminal auth, retry hints and malformed replies. The installed CLI runs
the same request through recorded input and injected HTTP. All responses and usage are synthetic.

The [SageMaker fixture](sagemaker-decider.json) exercises Strands Decider through a mocked
ordinary `InvokeEndpoint` call. The pinned triage request and reply are synthetic and their
bytes match the recorded digests. The paired clients check deployment locks, named and
numeric choice order, wrapper and container error statuses, and strict response decoding.
The Python read-timeout fixture verifies stream closure before the configured fallback.
The paired malformed JSON fixture keeps the `nonconformant_response` outcome.
Strands' documented four-decimal rounding can produce totals outside the current portable
tolerance. Those replies fail validation in this candidate.

The [Gemini Decisions fixture](gemini-decisions.json) pairs the published v1beta schema with
synthetic replies. Both SDKs serialize object state deterministically as explicit JSON text.
The checks distinguish Google's documented UTF-8 choice order from SDK wire order. They
also cover whole-request safety blocks, malformed replies, a valid zero answer, unknown
metadata, and credential precedence.

The [Cloudflare fixture](cloudflare-clef.json) covers the account-scoped Clef Flash REST
endpoint. Its synthetic requests and replies exercise numeric choice wire order, the REST
envelope, native model and usage metadata, permission denial, and capacity fallback.

The [Microsoft Foundry fixture](microsoft-foundry.json) combines the documented direct
System One endpoint with synthetic replies. Both ports check deployment scoping, explicit
credential overrides, refreshed Entra tokens, image reference rejection, and binary,
choice, and ordinal results. A native capture remains pending for the reply details.

Source test wrappers run both drivers through the ordinary repository gate. A separate maintainer
distribution check uses installed build tools and optional HTTPX. It builds an npm
tarball/wheel offline, installs into temporary directories, resolves npm root/adapter exports,
asserts Python import origin and reruns the same assertions. Its receipt records package/oracle
digests, source state, runtime versions and import locations. Cross-port comparison covers the
selected observations emitted by the drivers; it does not claim byte-identical complete results
with every runtime-specific diagnostic.

The [TypeScript](consumer.mts) and [Python](consumer.py) consumers exercise the unsuffixed
ordered client through their installed package names. Copy each example next to its installed
package, run TypeScript with NodeNext module resolution and strict type checking, then run both
examples. Each prints `billing 1` after checking typed and JSON policy equivalence, client
snapshotting, the production lock round-trip, a JSON envelope round-trip and rejection of an
unqualified target before dispatch. The [context routing cases](routing-cases.json) also pin the
ordered plan, fallback dispatch and lock identity for the three-target triage fixture.

Existing component suites remain required: `routing-cost` covers compiled-byte proxies versus native
usage, currency/missing/null price cases, entry races and detailed hypothetical explain calculations;
`identity` covers current descriptor/adapter pins across awaits, callback declarations, legacy
migration and numeric lock forms; `request` covers capability/count/Unicode/input bounds.
The drivers complement those cases rather than substituting a generated agreement oracle.

These checks are authored from accepted semantics; they are not an independent reviewer or a
protected release attestation. Source tests, installed-package mocks, documentation and live/released
support are different evidence. Actual provider/account/alias behavior and semantic model accuracy
remain unverified. Sanitized escaped failures should gain a minimal fixture, scope, rationale,
negative/progress pair and reviewable corrective task; never add customer transcripts or keys.
