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

A fully validated batch containing a native refusal still produces V1's `refused` error. Malformed
siblings take precedence. The validator preserves the native outcomes for subsequent interpretation;
it does not decide V2 partial acceptance. The explicitly selected [V2 response API](DECISIONS.md) preserves useful siblings under its acceptance
policy. Explicit ordered V2 compilation, I/O/quality routing and registered SDK production admission
are available; see [execution identity](IDENTITY.md).

Unavailable-sentinel support stays explicitly scoped and disabled in shipped descriptors. A native
zero plus an empty distribution is malformed by default. Explicitly enabled sentinel profiles retain
unknown confidence; an ordinal distribution with no probabilities supplies no V1 modal label. The
V2 response result represents that unavailable selection; V1 does not fabricate one.

The accepted V2 corpus includes explicit order for numeric-looking option IDs. A V1 JavaScript
object reorders integer keys, so it cannot express every V2 definition. Tests identify that bridge
limitation rather than treating a reordered V1 object as proof of V2 conformance. The ordered V2 response view can represent it; the production ordered
compiler binds that view to a native request artifact; real transport integration must preserve it. Other applicable decoded native corpus cases exercise the real
validator in both ports; generated legacy parity vectors are supplementary, not the sole oracle.

Validation checks decoded values. The [V2 wire policy](TRANSPORT.md#v2-wire-policy) and
[HTTP conformance drivers](conformance/README.md) additionally cover parsing, body limits, media types
and duplicate raw JSON members at the transport boundary. Offline structural tests do not prove model accuracy,
calibration, live availability or semantic equivalence. No additional dependency or live call is needed.


The [transport policy](TRANSPORT.md) documents conservative network/timeout classification,
observed HTTP metadata, cancellation and total-deadline controls. Mocked adapter/client regressions
exercise configured fallback; unknown runtime errors remain internal and live behavior is unverified.

The explicit V2 development-client tests exercise named per-tier/question cutoff selection, strict/partial
refusals, preserved rejected evidence, configured technical and quality fallback, cancellation, spent
total deadlines, hooks and exact compiled body/header scope through controlled HTTP adapters. They
retain independent hand-authored expectations; no live/model-quality or released conformance follows
from these tests. Explicit [cost and time policy](COSTS.md) tests now cover retained known reservations, D5 unknowns,
exact decimal equality, explain agreement and allocation-versus-total deadlines. [V2 identity tests](IDENTITY.md) cover registered production admission, unbound IDs, corrupted and
unsupported locks, changed descriptor/adapter/policy identities, post-send staleness and deadline
widening. Generated identity bytes check port agreement and are supplementary evidence, not an
independent semantic oracle. The HTTP/client drivers and installed-package checks complement these
component tests; independent review, trusted release validation and live behavior remain separate.
