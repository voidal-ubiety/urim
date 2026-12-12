# Portable decision profile 1

Status: **versioned contract and independent synthetic cases**. Explicit opt-in
[V2 response APIs](../../DECISIONS.md) implement decoding, results and readers. The existing client remains
`urim/1`; explicit ordered V2 compilation and client I/O/quality routing are available, with
[registered SDK production admission](../../IDENTITY.md). No live model conformance is certified.

[contract.json](contract.json) identifies `urim/poc-1`, its numeric policy and target envelope
`urim/2`. [spec.ts](spec.ts) re-exports the type-only public data views; [cases.json](cases.json) supplies
hand-authored expected values, native requests/replies and invalid-input witnesses. Expected values
are not exported from either SDK or the existing generated fixture suite.

## Common request meaning

Retain code-first V1 `defineDecision`; use the explicit `defineDecisionV2` companion and
`compileRequestV2` (Python equivalents) for ordered V2 authoring. `Request` is their compiled data
view, not a new JSON/YAML configuration language. V2 supplies explicit question and option/level order. Do not infer ordinal order from numeric
object keys, sort it lexically, or silently migrate an ambiguous legacy record.
V2 authoring must also distinguish a self-contained binary instruction from separate criteria.
Do not infer that nonempty legacy yes/no descriptions are redundant. The V2 helper
requires that distinction explicitly; existing V1 helpers/defaults remain unchanged.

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

The V2 envelope retains V1 contract/tier/attempt/fallback/threshold/usage/request-ID/time metadata,
changes its marker to `urim/2`, and replaces the label-only `answers` map with ordered `outcomes`,
`acceptance` and `modelIdentity`. `Projection` in spec.ts/cases.json checks the changed semantic core,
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
`acceptance_failed` with the V2 envelope and per-question outcomes. That tag belongs to the
explicit V2 result data and is not added to the V1 error/retry registry. Preflight unsupported requests
use `invalid_definition` with question-specific reasons; malformed replies use
`nonconformant_response`. Neither unsupported features nor model refusals are outages.
Policy-quality escalation, transport fallback, shared exposure and deadline execution are distinct
contracts; no automatic retry/fallback follows simply from these outcome tags.

Raw capture changes only optional raw-body retention. Normalized values and acceptance must be
identical with capture on/off. Preserve the original response when enabled; a raw copy cannot repair
a lossy mapping, missing data or an unverified model identity.

## Migration and consumer map

Additional native fields alone could be additive in V1; a legacy native score can already retain
its numeric value. The reason for the major marker is the partial/refusal/abstention contract:
old complete-answer consumers and interpret callbacks must never mistake it for a V1 success.
V1 correctness fixes still need compatibility checks; V2-only profile restrictions are not silently
installed as new V1 defaults.

| Surface | Compatibility requirement |
| --- | --- |
| Current `decide`, `Answer.value`, `interpret` | Keep V1 defaults/string labels and signatures. The opt-in response API changes none of them. |
| V2 calls | Use the explicitly selected response API/return types; use the explicit ordered compiler; the client integrates I/O/quality, explicit cost/time policy and registered production locks; live/release gates remain. Never silently change an installed V1 client. Do not feed partial V2 outcomes to the legacy interpret callback. |
| Envelope readers | Existing V1 readers already reject other major markers and ignore additive V1 members. Use the separate V2 reader; never relabel a V2 object as V1. |
| Legacy projection | Only an explicit reviewed projection of complete answers with known string selections can produce V1 labels. It is lossy; V2 distributions/outcomes/identity must not be claimed preserved. |
| Definition/lock identity | Bind the profile/result format and relevant adapter/policy revisions before production V2 execution. An old V1 lock does not certify V2 semantics; use the explicit [V2 lock path](../../IDENTITY.md). |
| Codecs and types | Request-aware validation, native DTO mappings, ordered options, result types and error registry need coordinated updates. The V2 response boundary is checked against independent cases; this does not certify the integrated client. |
| Python boundary | Keep snake_case public attributes and camelCase JSON through the existing boundary; user IDs/native data remain untouched. |
| Packaging/versioning | Both ports adopt the same contract and cases together. Envelope major version is independent of the eventual package SemVer; V2 response exports are explicit and package versions are unchanged. |

The corpus is consumed by **both language tests**. They check hand-authored data, independent
arithmetic, native/portable association, invalid-input witnesses and actual legacy-reader behavior.
The additional V2 tests run the actual response normalizer and reader against these independent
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

The [V2 compiler](../../DECISIONS.md#ordered-code-first-compilation) requires explicit revisioned scoped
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

### Jev image input

For `jev-preview` with an image field, set the following member on both the routing target
and its capability profile. The SDK compares those scopes before compiling the request.
Missing, disabled, or mismatched headers prevent dispatch.

```json
"featureHeaders": { "TypeSafe-Danger-Zone-Images": "true" }
```
