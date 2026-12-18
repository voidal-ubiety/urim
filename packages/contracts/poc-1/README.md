# Portable decision profile 1

[The decision API](../../DECISIONS.md) compiles ordered questions, decodes replies and validates
portable results. [Production admission](../../IDENTITY.md) requires a registered execution lock.
These synthetic cases exercise the contract without making live provider calls.

[contract.json](contract.json) identifies `urim/poc-1`, its numeric policy and target envelope
`urim/2`. [spec.ts](spec.ts) defines the fixture shapes using public SDK types. [cases.json](cases.json) supplies
hand-authored expected values, native requests/replies and invalid-input witnesses. Expected values
are not exported from either SDK or the existing generated fixture suite.

## Common request meaning

Use `defineDecision` / `define_decision` to author a decision. A caller supplying complete tiers
can use `defineResolvedDecision` / `define_resolved_decision` and `compileRequest` / `compile_request`.
`CompiledRequest.request` is a `DecisionRequest`. It keeps question, option and level order.
Numeric object keys cannot recover the original order. Specify separate binary criteria explicitly
when the instruction alone does not describe what yes and no mean.

| Primitive | Portable meaning |
| --- | --- |
| Binary | Probability that the supplied condition is true; display labels are fixed strings yes/no. |
| Choice | Provider-selected string option ID; preserve a supplied distribution. |
| Ordinal | Expected zero-based rubric position, separate from the derived modal level ID. |

The initial profile accepts JSON-object state, string instructions, nonempty unique question IDs
and string choice/level IDs. The ceilings are 400 questions and 255 choice options; choice has at
least two options and ordinal has 2–10 ordered levels. Independently verified endpoint/model/account
limits can be lower and still govern eligibility; an unspecified native limit is not unlimited.
These are the common profile's bounds, not a claim that native endpoints support nothing else.
Reject non-finite numbers and integer state values outside ±(2^53−1) before I/O; do not silently round
or stringify. Opaque names, including prototype-looking names, require own-key/safe-map handling.
Question/option equality is exact and case-sensitive; Boolean false and string "false" are distinct.

Applicability is provider + endpoint family + requested model + profile/adapter revision, with any
documented account/deployment conditions retained. A compatible body vocabulary alone does not
prove a model supports every primitive or that an account has access. Unknown capability is a
preflight `invalid_definition` with a question-specific unsupported reason.

The two native family references checked on **2026-11-14** are:

- `systemone_api`: [TypeSafe System One API](https://docs.typesafe.ai/api/system-one.md).
- `systemone_score`: [ordinal interpretation](https://docs.typesafe.ai/primitives/score).
- `systemone_confidence`: [confidence meaning](https://docs.typesafe.ai/confidence).
- `decisions_api`: [OpenAI Decisions API](https://developers.openai.com/api/reference/resources/decisions/methods/create).
- `urim_policy`: this document and contract.json, identifying Urim's choices rather than vendor claims.

System One uses named maps, string choice IDs and zero-based score distributions. Decisions uses
named arrays, also supports Boolean choice IDs, and can refuse an individual question. Its Boolean
IDs are outside this common string-ID profile. The fixtures use neutral family/model identifiers;
they are synthetic examples, not captured provider output, model availability or published support.

## Encoding and correlation

- System One maps object state to `state`, instructions to the named question, choice descriptions
  to `criteria`, and ordinal descriptions to an ordered criteria array.
- Decisions maps object state to an `input_json` user message, names each question, and preserves
  choice value/description and ordered level label/description pairs.
- A self-contained binary instruction is common. Separate positive/negative criteria map natively
  to System One's true/false criteria. The default Decisions profile **rejects** those separate
  criteria before I/O; it has no dedicated predicate-criteria field. Never silently omit them.
  A future explicit adaptation needs its own reviewed evidence/profile; merely containing the text
  in a rewritten prompt does not establish equivalent inference behavior.
- Correlate by explicit names. Require exactly the requested ID set; reject duplicates, unknown IDs,
  missing answers, null names for named requests and wrong primitive tags. A robustness case permits
  a reordered named array and emits original request order; this is not a provider-order claim.
- Validate against the original option set. Decisions ordinal probability entries must map both
  their label and numeric position to the declared rubric. Never trust array position alone.
  JSON parsing/size/content-type/duplicate raw object-member handling must be covered at the wire
  boundary; decoded-value corpus checks do not establish that full boundary.

## Normalized answers and numeric policy

The `urim/2` envelope retains V1 contract/tier/attempt/fallback/threshold/usage/request-ID/time metadata,
changes its marker to `urim/2`, and replaces the label-only `answers` map with ordered `outcomes`,
`acceptance` and `modelIdentity`. `DecisionProjection` in the fixture contract checks the changed semantic core,
not every member of a complete envelope.

An answered outcome holds `answer.kind`, `nativeValue`, `selectedOptionId`, `confidence` and
`distribution`. Refused outcomes have no answer and retain an unknown reason as null. A policy
abstention retains its validated answer and an explicit `quality_threshold` reason; it is not a
native refusal.

- Binary `nativeValue` is P(yes), within [0,1]. Select yes at p≥0.5, otherwise no; a tie's derived
  confidence is zero. `binary_margin_v1` is |2p−1| rounded half-up to 12 decimal places (compute
  floor(margin × 10^12 + 0.5) / 10^12 in binary64; do not use language-default bankers rounding). Selection and
  calculation do not imply acceptance or empirical accuracy. No native binary distribution is
  fabricated from the scalar probability.
- Choice selection preserves the native string ID. Do not substitute an ordinal index or another
  confidence measure. The System One profile additionally requires a selected modal option under
  its documented choice meaning; do not invent an undocumented cross-provider confidence formula.
- Ordinal `nativeValue` preserves the expected index within [0,n−1]. The selected level is a separate
  argmax over available probabilities, with first-declared level winning a tie. An expectation of
  1.7 over three levels can select the level at index 2; neither field replaces the other.
- A supplied distribution must cover every option exactly once, contain finite probabilities in
  [0,1], and sum to 1 within absolute tolerance 1e−6. Do not fill holes, clamp or renormalize.
  Ordinal expectation and the complete weighted distribution must agree within 1e−5 index units.
  These are explicit profile tolerances, not vendor precision promises or calibration.
- `confidence.nativeValue` preserves the supplied native number or null. Effective `value`,
  `source` and `formula` distinguish native (`provider_unspecified` here), derived
  (`binary_margin_v1`) and unavailable (all three null). A formula tag does not imply calibrated
  correctness. Missing and known zero are different.
- Default documented native choice/score profiles require confidence and a distribution.
  Missing required decision data fails the whole response as `nonconformant_response`; partial
  mode cannot bless malformed data. The nullable common fields do not authorize guessing.
  `conditional_unavailable` is a **synthetic extension profile**, disabled for both defaults.
  Only separately documented, scoped endpoint/model sentinel evidence can enable it. Then the raw
  native zero remains recorded, effective confidence/distribution are null, and no modal label is
  invented. The condition text is not a production capability grant.
- Requested and returned model strings are separate. An echoed alias, local tier version or
  date-looking returned string cannot populate `resolved`. A non-null immutable revision needs
  independently verified resolver evidence tied to the actual serving scope; no such evidence is
  claimed by this corpus. Missing metadata remains unknown, never copied from a request.
  If the endpoint requires a missing metadata field, reject the native body and keep the missing
  value unknown in diagnostics; nullable projection fields cannot make that body conformant.
- Supplied token counts use nonnegative exact integers; unavailable counts/cost stay null. The
  projection fixtures check tokens, not pricing, aggregate budget guarantees or provider billing.

## Acceptance, errors and raw data

Strict mode accepts only when every requested outcome is answered and accepted by explicit policy.
Partial mode permits answered siblings alongside valid refusals/abstentions, but requires at least
one answered outcome. All-refused/all-abstained is rejected. Malformed, missing or ambiguously
correlated native answers invalidate the whole response in either mode.

`DecisionResult.ok` is true only for accepted/partial acceptance; rejected acceptance yields
`acceptance_failed` with the `urim/2` envelope and per-question outcomes. That tag belongs to the
explicit ordered result data and is not added to the V1 error/retry registry. Preflight unsupported requests
use `invalid_definition` with question-specific reasons; malformed replies use
`nonconformant_response`. Neither unsupported features nor model refusals are outages.
Policy-quality escalation, transport fallback, shared exposure and deadline execution are distinct
contracts; no automatic retry/fallback follows simply from these outcome tags.

Raw capture changes only optional raw-body retention. Normalized values and acceptance must be
identical with capture on/off. Preserve the original response when enabled; a raw copy cannot repair
a lossy mapping, missing data or an unverified model identity.

## Reading stored results

The `urim/1` record format requires a complete set of labels. Ordered decisions can include a
refusal, abstention or partial acceptance. A caller projecting those results to labels must
check each outcome first.

| Stored data | Appropriate reader |
| --- | --- |
| `urim/1` record | `readEnvelope` / `read_envelope` |
| `urim/2` ordered outcomes | `readDecisionEnvelope` / `read_decision_envelope` |
| Registered execution lock | `parseExecutionLock` / `parse_execution_lock` followed by [identity validation](../../IDENTITY.md) |

Stored format markers describe the data. A package update never changes a saved record’s meaning.

The corpus is consumed by **both language tests**. They check hand-authored data, independent
arithmetic, native/portable association, invalid-input witnesses and actual legacy-reader behavior.
The additional ordered tests run the actual response normalizer and reader against these independent
expected outcomes. The explicit compiler also consumes the independent native request cases.
[Full HTTP/client conformance](../../conformance/README.md) now consumes the same corpus with explicit
client-stage error expectations and additional wire/chain cases. Installed-package mocks and
component fallback/quality/budget/lock checks remain distinct from separately authorized live verification.

To add an escaped regression: sanitize it into a minimal native/request pair, assign its endpoint/
model/version/evidence scope, state the independently justified expected outcome, and include a
counterexample/valid boundary. Never use customer transcripts, credentials or a candidate's output
as its own oracle. Documentation, synthetic, captured and live evidence must remain distinguishable;
this corpus is **synthetic only**. No statistical calibration or additional provider framework is
introduced.


## Scoped compiler validation

The [ordered compiler](../../DECISIONS.md#ordered-code-first-compilation) requires explicit revisioned scoped
capability configuration and returns no request on unknown/unsupported/mismatched support. A model
name in a descriptor is not proof of feature/account access. Conditional headers survive in the
compiled wire artifact; the development compiled-send interface forwards them and preserves the selected API scope.
This is not a new lock format or complete runtime admission.

Primary request references rechecked2026-11-15: [Decisions](https://developers.openai.com/api/reference/resources/decisions/methods/create)
includes narrower input_json container/value/compact-UTF-8 bounds. The compiler applies them with
documented conservative key/value counting. [System One model documentation](https://docs.typesafe.ai/models)
distinguishes default and header-enabled context limits. Exact native token/context eligibility
requires an applicable measurement/admission mechanism; guessed token ratios do not establish it.
No new live/model/account or immutable serving-revision evidence was collected.

### Perplexity Guardian selection

For a security review, choose `guardian-1-decider` to keep the model version fixed.
Use `guardian-decider-latest` to evaluate the current version. The [direct API](https://docs.perplexity.ai/docs/decisions/guardian#models)
also accepts the `perplexity/` prefix on either name. It echoes the requested ID,
so an alias response cannot establish which version ran. Recheck thresholds
before changing a pin.

Use `decisionModels(Provider.Perplexity)` or `decision_models(Provider.PERPLEXITY)`
to list the available selectors. Set the same ID on the tier and its capability
profile. Urim supports Noul, Choice and Score on this route. For a PNG or JPEG,
set `imageField` or `image_field` to the input field containing the data URL.
Urim places the image part in that field within `state` on the direct
`https://api.perplexity.ai/v1/decisions` endpoint. Other selectors retain their
existing image support.

### Jev model selection

Use `decisionModels(Provider.TypeSafe)` in TypeScript or `decision_models(Provider.TYPESAFE)`
in Python to list direct selectors. On December 18, 2026 the [provider alias table](https://docs.typesafe.ai/models#aliases)
mapped `jev-preview` to `jev-1.16.0` and `jev-latest` to `jev-1.14.0`.
Archived preview replies can identify 1.14. Pin an exact ID to select a fixed version.

### Jev image input

For `jev-1.14.0`, `jev-1.16.0` or `jev-preview` with an image field, set the following
member on both the routing target and its capability profile. The SDK compares those scopes before compiling the request.
Missing, disabled, or mismatched headers prevent dispatch.

```json
"featureHeaders": { "TypeSafe-Danger-Zone-Images": "true" }
```
