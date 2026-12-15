# Native reply validation and V1 compatibility

The family codecs validate every native answer against the actual encoded definition before
reducing it to a label or handling a refusal. A malformed reply returns `nonconformant_response`
with tier and available request-ID context. No native value is clamped, filled or renormalized.

The [portable contract](contracts/poc-1/README.md) defines the intended meanings and tolerances.
Validation checks named correlation, kind, typed option membership, finite unit probabilities and
confidence, complete distributions, and ordinal range/expectation/position. System One score legends
must preserve the requested criteria. Supplied distributions sum to one within absolute 1e-6;
expected scores agree within 1e-5 zero-based index units. Modal ordinal ties follow definition order,
including when Decisions probability rows are reordered. Native distributions/values are unmodified.

This corrects older permissive V1 decoding: null-name positional guessing for named requests,
duplicates/unknown names, wrong kinds, out-of-range confidence and incomplete/inconsistent
probabilities no longer become successful answers. All current encoders send named requests.
Synthetic mocks relying on those shapes must provide valid native data or expect the typed error.
The version marker, signatures, labels, confidence formula tags, model checks, metadata behavior,
locks, request generation, fallback policy and optional raw retention are unchanged.

The record client returns `refused` when a validated batch contains a refusal. Malformed
siblings take precedence. The [ordered response API](DECISIONS.md) preserves useful siblings
under its partial acceptance policy. See [execution identity](IDENTITY.md) for production checks.

Shipped descriptors disable unavailable sentinels. By default, a native zero with an empty
distribution is malformed. When a profile enables the sentinel, confidence stays unknown.
An ordinal answer without probabilities has no selected level.

The shared corpus includes numeric-looking option IDs. JavaScript objects reorder integer keys,
so both clients that compile ordered questions use explicit arrays. The two ports verify native
order against independently authored cases and supplement them with generated parity vectors.

Validation checks decoded values. The [Compiled wire policy](TRANSPORT.md#compiled-wire-policy) and
[HTTP conformance drivers](conformance/README.md) additionally cover parsing, body limits, media types
and duplicate raw JSON members at the transport boundary. Offline structural tests do not prove model accuracy,
calibration, live availability or semantic equivalence. No additional dependency or live call is needed.


The [transport policy](TRANSPORT.md) documents conservative network/timeout classification,
observed HTTP metadata, cancellation and total-deadline controls. Mocked adapter/client regressions
exercise configured fallback; unknown runtime errors remain internal and live behavior is unverified.

The explicit Policy-based development-client tests exercise named per-tier/question cutoff selection, strict/partial
refusals, preserved rejected evidence, configured technical and quality fallback, cancellation, spent
total deadlines, hooks and exact compiled body/header scope through controlled HTTP adapters. They
retain independent hand-authored expectations; no live/model-quality or released conformance follows
from these tests. Explicit [cost and time policy](COSTS.md) tests now cover retained known reservations, D5 unknowns,
exact decimal equality, explain agreement and allocation-versus-total deadlines. [Execution identity tests](IDENTITY.md) cover registered production admission, unbound IDs, corrupted and
unsupported locks, changed descriptor/adapter/policy identities, post-send staleness and deadline
widening. Generated identity bytes check port agreement and are supplementary evidence, not an
independent semantic oracle. The HTTP/client drivers and installed-package checks complement these
component tests; independent review, trusted release validation and live behavior remain separate.
