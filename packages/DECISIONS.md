# Ordered decision API

`UrimClient` runs ordered definitions created with `defineDecision` or Python's `define_decision`.
Give each client a routing policy and optional provider-keyed credentials. Both ordered
entry points resolve those keys when constructed. A provider override wins over the adapter's
environment lookup. An explicit `env` mapping supplies the entire environment for that client,
including an empty mapping. Otherwise the client reads only configured adapter key names from the
host. Build a new client to pick up key rotation. A compact
`{provider, model}` tier binds to one exact configured target and its scoped capability. The
configured tier version identifies the SDK tier. The result reports the provider's returned model
and leaves the serving revision unresolved.
`routingContext` / `routing_context` accepts application metadata that stays local to the call.
With a static policy, target order comes from the definition. See the offline [TypeScript](conformance/consumer.mts)
and [Python](conformance/consumer.py) examples for a choice result and a registered execution lock.

Import `DecisionResult`, `QuestionOutcome`, `ExecutionPlan`, `PlanStep` and `FailureBranch` directly
from the package root. Use `RoutingPolicy` with both clients. Set the policy on `UrimClient` at
construction. Use `createPolicyClient` / `create_policy_client` when the caller supplies a policy
on each call. That client accepts a `ResolvedDefinition` with complete tiers. Construct one with
`defineResolvedDecision` / `define_resolved_decision`.

The package roots expose named values for providers, question kinds, acceptance and outcome status,
failure reasons, and error codes. Use `NativeCamp`, `CapabilitySupport`, `ClientMode`, `CostMode`
and `QualityMetric` for the other closed routing inputs. Results also expose named values for attempt
outcomes, confidence provenance, assessments, cost, timing and execution-plan actions. Serialized
values keep their existing spellings. Python callers can use an enum member's `.value` wherever the
public type is a string literal. All application IDs, including custom adapter provider IDs, remain strings.

## Question types

The source SDK uses three question types. A model must support the operation before Urim can send it.

| Author once | System One | Decisions API | Checked result |
| --- | --- | --- | --- |
| `Choice` | `choice` | `choice` | Selected option ID |
| `Noul` | `noul` | `predicate` | Yes or no and the probability of yes |
| `Score` | `score` | `score` | Numeric score and selected level when available |

The name `Noul` honors Jev’s yes/no question. A probability of 0.5 or higher selects
`yes`. Omit separate criteria for a question that can run on either family. When
you supply `BinaryCriteria`, System One receives the yes and no descriptions under
`true` and `false`. A Decisions target rejects separate criteria before sending.

See [TypeScript](urim-ts/README.md#question-types) and [Python](urim-py/README.md#question-types)
for typed examples. The existing `ChoiceQuestion`, `BinaryQuestion` and `OrdinalQuestion`
imports and the stored `choice`, `binary` and `ordinal` kinds remain valid.

## Decision flows

Use a flow when several authored choice questions share one input and the result is an
application disposition. Make each case lead to another branch or an enum member owned by the
application. A reused branch contributes one question to the request.

```ts
import { FlowBranch, defineDecisionFlow } from "@voidal-ubiety/urim";

const start = new FlowBranch<Destination, Disposition>({
  question: destination,
  cases: {
    [Destination.Original]: Disposition.Billing,
    [Destination.Changed]: Disposition.ManualReview,
    [Destination.Unspecified]: Disposition.ManualReview,
  },
});
const flow = defineDecisionFlow({
  contract: "support.refund",
  input,
  tiers,
  start,
});
const result = await client.decide(flow, ticket);
if (result.ok) routeTo(result.disposition);
```

```python
from urim import FlowBranch, define_decision_flow

start = FlowBranch[Destination, Disposition](
    question=destination,
    cases={
        Destination.ORIGINAL: Disposition.BILLING,
        Destination.CHANGED: Disposition.MANUAL_REVIEW,
        Destination.UNSPECIFIED: Disposition.MANUAL_REVIEW,
    },
)
flow = define_decision_flow(
    contract="support.refund",
    input=input_schema,
    tiers=tiers,
    start=start,
)
result = await client.decide(flow, ticket)
if result.ok:
    route_to(result.disposition)
```

`explain` shows the packed question IDs before dispatch. A successful decision returns the
selected path, the accepted provider envelope, and the actual attempts. Every attempt validates
the complete reply. An eligible fallback sends the same full group and input within the remaining
deadline. A business disposition such as manual review completes the call.

For a question that requires native confidence, list its ID in `requiredNativeConfidence`
(Python `required_native_confidence`). An eligible scoped profile must declare
`nativeChoiceConfidence` (Python `native_choice_confidence`) as true. This declaration does not
change the provider payload. Flow graphs use one known input and strict group acceptance.
Run flows in development mode. In production mode, `explain` and `decide` return
`lock_violation` for a flow, even when its packed questions match a registered ordinary
decision. A flow lock must bind its graph and resolver as well as the provider request.
The [paired offline refund example](conformance/decision-flow/) exercises shared branches,
eligibility, whole-group fallback and production lock rejection.

## Routing rules

Start with scoped targets whose IDs appear in the decision's eligible tiers. The developer chooses
the measurement and threshold. This example uses a synthetic economy target.

```ts
import { FailureReason, type RoutingPolicy } from "@voidal-ubiety/urim";

const routing = {
  targets: [jevTarget, economyTarget, openaiTarget],
  selection: {
    rules: [
      {
        id: "highVolume",
        field: "site.callsPerMinute",
        atLeast: 500,
        tierId: economyTarget.tierId,
      },
    ],
    otherwise: jevTarget.tierId,
    onFailure: [{ reason: FailureReason.ProviderUnavailable, tierId: openaiTarget.tierId }],
  },
} satisfies RoutingPolicy;
```

```python
from urim import FailureReason, RoutingFallback, RoutingPolicy, RoutingRule, RoutingSelection

routing = RoutingPolicy(
    targets=(jev_target, economy_target, openai_target),
    selection=RoutingSelection(
        rules=(
            RoutingRule(
                id="highVolume",
                field="site.callsPerMinute",
                at_least=500,
                tier_id=economy_target.tier_id,
            ),
        ),
        otherwise=jev_target.tier_id,
        on_failure=(RoutingFallback(reason=FailureReason.PROVIDER_UNAVAILABLE.value, tier_id=openai_target.tier_id),),
    ),
)
```

Pass `routing` to `UrimClient`. Each rule and fallback names a tier in `targets`.
For configuration files, pass the decoded JSON object to `RoutingPolicy.fromJSON(document)`
or `RoutingPolicy.from_json(document)`. JSON uses the TypeScript field spellings.
For tier-order fallback, use `"on": ["provider_unavailable"]` or `"on": []` to stop on failure.
The current source rejects a reason-to-boolean object and unknown fields in routing costs,
price tables and price entries. Tier IDs remain your keys in `prices.entries`. A missing rate
means the estimate is unknown, so a cost cap alone cannot prevent that request.

The first matching rule supplies the initial tier. Missing measurements fall through to
`otherwise`. Present operands must be numbers. Pass a nested object such as
`{ site: { callsPerMinute: 500 } }` as the per-call routing context. It stays local.
With `skipUnsupported` / `skip_unsupported`, an ineligible preferred tier can fall through to
the eligible `otherwise` tier before any send. Follow-on sends require a configured failure reason,
and a decision invokes each tier at most once. HTTP authentication errors are terminal.
Use a policy without `selection` for the definition's declared tier order.

`explain` and the result include the matched rule, actual primary tier and ineligible initial
targets. The attempt trace records the failure that led to each fallback. Production locks bind
the rule order, fields, thresholds, scoped targets and fallback mapping. The per-call measurement
does not enter the lock.

## Request and response primitives

`decodeDecisionReply`, `buildDecisionResult` and `readDecisionEnvelope` (Python: `decode_decision_reply`,
`build_decision_result`, `read_decision_envelope`) implement the [portable response contract](contracts/poc-1/README.md).
The legacy `createClient` / `create_client` path continues to use record definitions, labels,
interpret callbacks, and `urim/1` envelopes and locks. The ordered decode and build functions are pure
operations over the supplied request and reply.

`DecisionEnvelope` describes the `urim/2`
frame. TypeScript's reader returns the checked envelope or issues. Python's reader returns
`(ok, issues)` and leaves typed reconstruction to `from_json`. Use
`readEnvelope` / `read_envelope` for the separate `urim/1` frame.

A `DecisionRequest` is the compiled in-memory view of the actual request: endpoint family, wire model,
JSON-object state, ordered questions/options, explicit strict/partial acceptance and raw selection.
It is not a new authoring/configuration language or a capability/dispatch grant. Its producer must
preserve actual sent meaning/order and verify model/endpoint/account eligibility before I/O. The explicit compiler below binds this view to a native request artifact. The explicit client below integrates transport and quality;
registered SDK production admission uses the [execution lock](IDENTITY.md). Never infer that legacy binary descriptions are redundant or silently drop criteria.

```ts
import { decodeDecisionReply, buildDecisionResult, readDecisionEnvelope } from "@voidal-ubiety/urim";
// compiledRequest is a CompiledRequest from the same attempt as tier and reply.
const decoded = decodeDecisionReply(compiledRequest.request, tier, reply, {
  policyRejectedIds: [], // explicit caller policy results, not automatic threshold evaluation
});
const result = buildDecisionResult({
  def: decision,
  contractHash,
  tier,
  decoded,
  cuts: {},
  attempts,
  requestIds: {},
  at: new Date().toISOString(),
});
if (result.envelope) {
  const checked = readDecisionEnvelope(JSON.parse(JSON.stringify(result.envelope)));
  // Use outcomes/acceptance/modelIdentity. Never relabel this object as urim/1.
}
```

Python uses `DecisionRequest`, `Question` and `QuestionOption` from `urim`, with snake_case attributes.
Use `urim.boundary.to_json` for camelCase JSON. After `read_decision_envelope(wire)` succeeds,
`from_json(DecisionEnvelope, wire)` restores typed nested outcomes/answers and frozen containers.
The boundary selects a dataclass union only for one matching literal discriminator; unknown or
ambiguous data do not acquire a guessed variant. `from_json` itself assumes prior validation.

Decoding validates all native answers before reducing them. It preserves native expected ordinal
index separately from the modal selected level, declared order even for numeric-looking IDs,
complete labeled distributions and confidence provenance. A well-formed refusal retains siblings.
Strict accepts only all-answered; partial requires at least one answered outcome. Explicit
`policyRejectedIds` / `policy_rejected_ids` turn answered items into quality abstentions without
losing their answers; IDs must be unique requested strings and apply only to answered items.
Automatic cutoff selection and quality fallback are separate policies.

Policy rejection returns `ok: false`, `acceptance_failed` and the full `urim/2` envelope/outcomes.
Malformed native data invalidate the complete response in either mode; unsupported compiled views
return `invalid_definition`. Such failures have no invented envelope. Errors are portable data;
the existing `UrimError` and V1 retry list are unchanged. HTTP error classification reuses existing
rules and preserves request ID/status/retry information; milliseconds remain milliseconds.

Default profiles require native confidence/distributions and model/token metadata. Missing required
data fail, never become invented zero or an echoed request model. The explicit unavailable sentinel
option stays conditional on separately reviewed endpoint/model evidence; shipped descriptors do not
enable it. Unknown confidence/mode can then stay null while the raw native zero/expectation remains.
A model alias, returned date-looking string or local tier version never establishes an immutable
serving revision: this decoder always sets `resolved: null`.

`captureRaw` / `capture_raw` retains a snapshot of the decoded native JSON after successful native
validation, including acceptance-rejected results. It cannot change normalized values or acceptance.
Malformed replies remain available to the calling transport, not in an invented success envelope.
Non-JSON/cyclic data are rejected consistently in both modes. Defensive in-memory JSON depth limits
are 64 for compiled/native inputs and 128 for the full envelope including retained raw data; these
are local API limits, not provider claims. Raw/native/user keys retain their original spelling.

The result builder reuses the legacy metadata calculations while explicitly selecting ordered fields.
It checks decoded tier/acceptance consistency and frame shape; a secondary tier without supplied
failure history cannot invent an outage reason. Frame metadata, contract hashes, prices and attempt
history are caller-supplied data, not execution attestations. Old V1 locks cannot certify ordered decision semantics;
the [execution contract](IDENTITY.md) binds profile, adapter and policy for registered SDK calls.

The separate reader validates version, required members, finite numeric units, confidence/distribution/
score consistency, outcome acceptance, ISO timestamp format and retained metadata shapes. Additive
JSON fields are allowed. This establishes data consistency, not provenance, truthful timestamps,
calibrated correctness, model availability, effective capability grants or live serving identity.
Offline synthetic cases and local builds do not establish released support or model quality.

## Configuring fallback by name

The package roots export `FailureReason` for routing and `ErrorCode` for inspecting errors.
For example, set `on: [FailureReason.ProviderUnavailable]` in a TypeScript policy or
`on=(FailureReason.PROVIDER_UNAVAILABLE,)` in a Python policy. Both serialize as
`["provider_unavailable"]` and match existing locks with that value. An outage can then
advance to the next tier. An authentication failure stops. Inspect it with
`error.type === ErrorCode.Auth` in TypeScript or `error.type == ErrorCode.AUTH.value`
in Python. The Python error field retains its original string-literal type.
Only ordered policies support the additional
`acceptance_failed` reason for a rejected result.

## Ordered code-first compilation

Use `defineResolvedDecision` / `define_resolved_decision` for direct compilation or per-call routing.
Supply a contract name, fully specified tiers, a schema adapter and an ordered sequence of
`Question` values. Each question has its own string ID. Binary questions explicitly use
`criteria: null` for a self-contained instruction, or supply both separate yes/no criteria. Choice
options and ordinal levels use ordered `QuestionOption` arrays. No legacy record is silently converted;
numeric-looking object keys cannot recover lost declaration order.

```ts
import { defineResolvedDecision, compileRequest } from "@voidal-ubiety/urim";
const resolvedDecision = defineResolvedDecision({
  contract: "routing@1.0.0",
  tiers: [configuredTier],
  input: inputSchema,
  questions: [
    {
      id: "urgent",
      kind: "binary",
      instructions: "Is this an urgent request?",
      criteria: null,
    },
  ],
});
const compiled = compileRequest(resolvedDecision, configuredTier.id, inputValue, {
  capability: reviewedCapability, // explicit scoped configuration; no implicit model-list grant
  acceptance: "strict",
  captureRaw: false,
});
if (compiled.ok) {
  // A compiled transport must send wire.url/body/headers without changing their meaning.
  // Decode that attempt with compiled.compiled.request and the selected tier.
}
```

Python uses `define_resolved_decision(contract=..., tiers=..., input=..., questions=...)`, then
`compile_request(definition, tier_id, input, capability=...)`. `Question`, `QuestionOption`,
`CapabilityProfile`, `CompiledRequest` and compile result types retain snake_case attributes;
`to_json`/`from_json` preserve the typed compiled artifact at the existing JSON boundary.
A resolved definition can supply metadata to `buildDecisionResult` / `build_decision_result` directly.

A capability profile identifies `id`, `revision`, `profile: "urim/poc-1"`,
`adapterRevision: "urim/request-1"`, provider/family/exact wire model, endpoint, API-version label,
feature headers, explicit support state, question kinds, known question/choice/ordinal count limits
and documentary source URLs. No capability profiles are automatically inferred from descriptor
model rows. Supply a reviewed profile applicable to the caller's actual deployment/account scope;
unknown, unsupported, missing or mismatched support produces `invalid_definition` with question
context and no compiled artifact. Nullable counts mean unknown and reject the relevant use.
Configured counts can narrow the common profile; they cannot enlarge its bounds.

`endpoint` defaults to the descriptor URL, `apiVersion` defaults to null and `featureHeaders` to
empty. Overrides must match the selected profile exactly; header names compare case-insensitively
without accepting duplicate spellings. Credentials, cookies and transport ownership headers are
rejected from these feature maps. Endpoint/source URLs must be HTTPS without credentials, query
or fragment; there is no redirect handling. Secret values do not belong in profiles. The returned
wire artifact contains the normalized required feature headers and the artifact carries the API
version label and hash of the complete selected profile. The label does not automatically signal
an API version to a server: reviewed endpoint/header rules and the real transport must do that.
The legacy adapter send method does not forward these extra headers and must not be assumed to support this path.

Schema parsing and optional pure preparation run before request validation; failures return typed
`invalid_input` without copying input or exception text into diagnostics. Caller-owned questions,
tiers, state and profiles are snapshotted rather than frozen in place. Callback bindings are captured;
Urim cannot prove that caller code is pure or that external mutable closure state stayed unchanged.
System One preserves separate binary criteria; the default Decisions mapping rejects them rather
than dropping or rewriting them. The compiled view and native body share the snapshotted state/order.

Known narrower Decisions `input_json` bounds are checked in addition to the common profile:32
container levels,10,000 values and256KiB compact UTF-8 JSON. Local counting starts the root container
at one and conservatively includes object key strings as well as all JSON values; it can reject
some inputs a provider would accept. Text lengths use Unicode code points, bytes use compact UTF-8;
these units are not token counts. Other native context/token, account, rate, availability and serving
revision conditions need applicable evidence and real admission/transport handling. No guessed
character/token ratio or compiler/profile hash proves those conditions.

Compilation is pure and performs no HTTP request, lock admission, retry, quality fallback or release.
Existing V1 clients/defaults/interpret/locks are unchanged. No compiled artifact is a remote execution,
account-access, immutable model, source-truth or release attestation. The independent request corpus
and synthetic conditional profiles exercise mappings; they do not certify live or released support.

## Explicit development client and quality fallback

`createPolicyClient` / `create_policy_client` takes a policy on each call and defaults to `dev`.
For `prod`, register a `PolicyBoundRegistration` with the definition, policy and
[execution lock](IDENTITY.md). A client-scoped `UrimClient` already owns its policy, so its
registration contains only the definition and lock. In Python, use `UrimRegistration` for that pair.
Both clients reject stale or unregistered execution before transport.
Optional explicit per-attempt/total known-estimate policy and per-target time allocations are
documented in [cost and deadline semantics](COSTS.md); they do not guarantee a provider bill ceiling.

A `RoutingPolicy` supplies exactly one `RoutingTarget` for every definition tier. Each target selects its
reviewed capability/endpoint/API-version/feature-header scope and optional ordered quality rules.
The client snapshots the definition and policy, parses/prepares input once and compiles all targets
before I/O. Invalid input or an unskipped compilation error stops before any send. With explicit
`skipUnsupported: true` (`skip_unsupported=True`), incompatible compiler targets are recorded as
`skipped_unsupported`, never as outages. No compatible targets yields `invalid_definition`.
For example, a Decisions target cannot represent separate yes/no criteria on a binary question.
With skipping enabled, an eligible System One target can answer that question for any valid ID.
Malformed prepared state ends the call with `invalid_input` before either target receives a request.

```ts
import { createPolicyClient } from "@voidal-ubiety/urim";
import { openaiDecisions } from "@voidal-ubiety/urim/adapters";
const policyClient = createPolicyClient({
  adapters: [primaryAdapter, openaiDecisions()],
  env: process.env,
  deadlineMs: 1500,
  onSettled: async (record) => {
    /* record.settled === "urim/2"; inspect record.result */
  },
});
const decisionResult = await policyClient.decide(resolvedDecision, inputValue, {
  targets: [
    {
      tierId: primary.id,
      capability: primaryProfile,
      quality: [
        {
          questionId: "urgent",
          metric: "binary_margin_v1",
          cutoff: 0.7,
        },
      ],
    },
    {
      tierId: secondary.id,
      capability: secondaryProfile,
      quality: [
        {
          questionId: "urgent",
          metric: "binary_margin_v1",
          cutoff: 0.8,
        },
      ],
    },
  ],
  on: ["acceptance_failed", "provider_unavailable", "timeout"],
  acceptance: "strict",
  captureRaw: false,
});
await policyClient.flush(); // joins hook completion; hook errors do not change the decision result
// Interpret an accepted result explicitly here; a thrown consumer exception never repeats I/O.
```

Python uses `RoutingPolicy(targets=(RoutingTarget(...), ...), on=(...), acceptance="strict")` and
`MetricCutoff(question_id, metric, cutoff)`. Call `await client.decide(definition, value, policy)`
and `await client.flush()`. Client defaults use `deadline_ms`; per-call `deadline_ms=None` disables
it, while omission inherits it. TypeScript uses the equivalent `deadlineMs: null` override.

`binary_margin_v1` is the named, rounded binary margin already carried by decoded binary answers;
`native_confidence` consumes native choice/ordinal confidence. A metric configured for the wrong
question kind, an unknown metric, duplicate rules or a nonfinite/out-of-range cutoff rejects before
I/O. Equality passes (`value >= cutoff`). Null/absent cutoffs preserve pass-through behavior.
Unavailable metrics fail a real cutoff while retaining null; no alternative metric or guessed zero
is substituted. Native confidence is not silently replaced by the top-option probability. These
values are not calibrated probabilities of correctness and do not authorize calibration/fitting.

Each native reply is validated completely before quality reduction. Failed cutoffs become existing
quality abstentions with their answer evidence intact. Strict requires all questions answered;
partial accepts at least one, retaining refused/abstained siblings. A strict refusal can advance only
when the caller explicitly configures `acceptance_failed`; it is never a technical outage. There is
one send per compatible tier, no sleep or same-tier retry, and no merging of answers across tiers.

`DecisionAttempt` adds `acceptance_failed` and `skipped_unsupported`, optional portable errors,
metric assessments, full decoded projections and selected capability references. Earlier useful
siblings remain in those projections after later failure or success. The final envelope's fallback
reason can be `acceptance_failed` or `unsupported`; the V1 error/retry registry is unchanged. Exhausted
quality fallback returns `acceptance_failed` with a rejected envelope; exhausted configured technical
failures return `all_tiers_failed` and retain attempt evidence. A later non-fallback error stops with
its own category, even if an earlier quality rejection occurred. No compatible tier is a definition
failure. The reader validates new evidence shapes and arithmetic, not historical execution truth.

The shipped opt-in HTTP adapters have a distinct `sendCompiled` / `send_compiled` method. The policy
client requires it, sends the compiled URL/body/feature headers and decodes the same DecisionRequest;
a legacy-only adapter is rejected. Compiled sends disable redirects, retain transport-owned auth
headers, and reuse conservative transport classification. Custom adapters remain caller-owned code.
Caller cancellation stops advancement and retains a started cancelled attempt when it returns a
result; Python task cancellation propagates. Once the total timer expires, later eligible tiers
record timeout without network calls. `onSettled` / `on_settled` runs once for a returned result in a
frozen `SettledDecision`; `flush()` joins asynchronous hooks and hook-error handling is isolated.

`captureRaw` retains the final validated native JSON; earlier attempts retain normalized projections,
not additional raw transcripts. Safe defaults do not serialize original transport exception objects;
custom adapter error messages are caller-controlled. A transfer failure cannot establish that a
provider did no work or billed nothing. The execution contract hash now includes declared
descriptor/adapter/behavior/callback identity alongside ordered schema/definition and routing policy.
See [identity and migration limits](IDENTITY.md): it is not a serving revision, account-access or
semantic attestation. No live verification or release is implied.
