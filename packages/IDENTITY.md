# Portable execution identity and locks

The policy client emits `urimContract: 2` and admits `lock: 2`. Legacy builders, CLI and lock readers
remain version 1. This is a programmatic code-first API, not a loader that executes JSON as code.
A lock is an inspectable configuration identity, not a signature, binary attestation or permission grant.

## Bound public data

`emitExecution` / `emit_execution` produces `document`, canonical `json`, a `sha256:` hash and explicit `limitations`.
The document contains the ordered definition (including schema, question/option and tier order),
normalized routing targets, capability profiles with their full model/endpoint/API/header conditions,
quality/cost/price policy, default/per-target deadlines, descriptor content hashes, selected adapter
revision declarations and declared callback IDs. Object member order is insignificant; array order
is significant. Targets follow definition tier order, failover names sort, optional policy defaults
are explicit, and feature header names normalize to lowercase. No per-call input enters the identity.

`behaviors` names maintained hash/request/response/metric/quality/routing/cost/deadline revisions.
These must advance when their corresponding behavior changes. They do not attest to a compiled
binary or dependency installation. A capability's `urim/request-1` mapping revision is separate from
an adapter's transport revision. Shipped System One HTTP adapters declare `urim/http-3/<descriptor hash>`
for ordered choice serialization. Decisions adapters declare `urim/http-2/<descriptor hash>`;
custom adapters supply a nonempty `revision` covering their behavior/configuration. Credential
variable names are public descriptor data; credential values and custom HTTP-client state are omitted.

Known descriptor hashes include the complete public descriptor with an explicit false default for
`confidenceUnavailableSentinel` and decimal-string HTTP status keys. Source/metadata changes can
therefore conservatively invalidate a lock even without a wire change. Unknown descriptors or missing
selected adapter revisions appear as unbound limitations and prevent strong lock creation.

Pass `HookIds` as `hookIds` in TypeScript or `hook_ids` in Python. It supports
`input`, `prepare`, `onSettled`/`on_settled`,
`onHookError`/`on_hook_error`, `clock`, and `transport`. The input ID covers both parser and schema
callbacks. Every present custom callback/transport needs a stable, caller-maintained identity.
Absent callbacks carry null; an ID on an absent callback is rejected. Missing required IDs appear in
limitations. Function source is never hashed. Changing a closure, custom transport configuration,
implementation or environment behind an unchanged ID cannot be detected: the caller must revise
its ID. Locks do not establish equivalent callback semantics, source truth, account access or model
accuracy. Mutable serving aliases remain aliases; returned and unknown resolved identity stay native facts.

The HTTP revision 2 declares the [Compiled wire policy](TRANSPORT.md#compiled-wire-policy). Response behavior
`urim/response-2` also forwards the already-pinned descriptor's explicit unavailable-confidence
setting through both ordered decoding/quality passes. Defaults keep that extension disabled. Existing
strong ordered locks with older declarations fail current registration; deliberately regenerate/review
them from the same code-first definitions and desired policy after upgrading. The schema markers
and canonical hash algorithm stay unchanged; do not automatically bless a changed lock at startup.

## Code-first registration

Provide the same adapters, callback IDs and default deadline for emission and execution. For example,
with an existing reviewed `decision`, `policy`, and `adapters`:

```ts
import { createPolicyClient, createExecutionLock, type HookIds } from "@voidal-ubiety/urim";
const hookIds: HookIds = { input: "app/input-1" };
const deps = { adapters, hookIds };
const inspection = createPolicyClient(deps);
const emitted = inspection.emit(decision, policy); // schema only; no parse, prepare or HTTP
const lock = createExecutionLock(emitted); // refuses unbound/corrupt data; retain/review this artifact
const client = createPolicyClient({
  ...deps,
  mode: "prod",
  registrations: [
    {
      definition: decision,
      policy,
      lock,
    },
  ],
});
```

```python
from urim import create_policy_client, create_execution_lock, HookIds, PolicyBoundRegistration

deps = dict(adapters=adapters, hook_ids=HookIds(input="app/input-1"))
inspection = create_policy_client(**deps)
emitted = inspection.emit(decision, policy)
lock = create_execution_lock(emitted)
client = create_policy_client(
    **deps,
    mode="prod",
    registrations=[PolicyBoundRegistration(decision, policy, lock)],
)
```

Do not regenerate locks automatically at startup to bless changed configuration. Load the retained
artifact with `parseExecutionLock` / `parse_execution_lock`. Parse failures return issues. On
success, TypeScript returns an `ExecutionLock` in `lock` and Python returns it in `value`.
These readers check the `lock: 2` format, the normalized document and its self-consistent hash.

Pass the parsed lock and the current emitted identity to `validateExecutionLock` /
`validate_execution_lock`. Validation returns no value on success and raises
`lock_violation` for invalid data or a mismatch with the current identity. Both ports return an `ExecutionLock` from parsing. The separate V1 format uses `Lock`.
`serializeExecutionLock` / `serialize_execution_lock` and
`createExecutionLock` / `create_execution_lock` also throw `lock_violation` on invalid input.
Version fields use parsed JSON numeric meaning: `2`, `2.0` and `2e0` all mean version 2 in both
ports. Booleans, strings, null, fractions and other version values are rejected. Canonical writers
emit `2`; readers do not retain lexical spelling. The hand-authored
[numeric version cases](contracts/poc-1/lock-versions.json) exercise both fields independently,
with self-hashes recomputed so unsupported-version checks are separate from hash corruption.
Standalone emission takes `RuntimeBindings`: adapter provider/revision data, hook IDs, present
custom hooks and default deadline. Python adapter records are `AdapterRevision`. `client.emit`
derives these from actual bindings and is preferred to manually declaring callback presence.

SDK `prod` requires at least one registration, validates every registration at construction and
matches the original definition object plus current execution hash on every call. Definition/policy
and callback references are captured for each operation; client hooks/IDs/transport bindings are
captured at client construction. Do not mutate callback semantics behind a stable ID. Descriptor and
selected adapter revisions are rechecked before each attempt, at adapter entry, and after awaiting
transport before decode. A stale pin returns `lock_violation` without fallback; an already-started
attempt retains observed timing/cost exposure. Subsequent calls perform fresh admission. Credentials
may rotate via the existing environment lookup; they do not change identity.

Per-call deadlines can narrow a finite pinned client default in `prod`; they cannot extend or disable
it. With no finite default a finite per-call limit is a narrowing. Explain uses the same preparation
and registration check but remains hypothetical; it does not authorize transport. User parse and
prepare each run once per operation, never during emission/startup. Schema rendering must be pure,
JSON-safe and stable: it is called for emission/admission. Registered SDK execution does not activate
an autonomous worker or establish released/live-provider conformance.

## Version 1 migration

`emit`/`parseLock`/`serializeLock` and their Python equivalents retain their existing formats. Existing
V1 absent/null descriptor pins remain readable and usable as **legacy-unbound**. V1 callback identity
is presence-only; a V1 lock cannot certify ordered decision semantics. A supplied nonnull V1 descriptor pin is now
enforced at production startup, call and attempt/send transitions. Deliberately wrong or stale pins
fail; nullable legacy locks do not silently acquire stronger guarantees.

V1 fit now captures known descriptor hashes before evaluation, rechecks them before producing a lock,
and emits null only for an unknown descriptor. Fitting an empty corpus is not quality evidence.
Calibration runs on record definitions. Keep the original lock, rebuild the ordered
code-first definition with reviewed capability/policy data, declare callback and adapter revisions,
emit/review a new contract, and create a new lock. Never relabel a V1 lock as `lock: 2`. Earlier `urim/2` envelope
hashes were informational and cannot be used as ordered execution locks; older envelopes remain readable.

Private context manifests, grants, run/account references and database/cache access remain outside
this public schema and SDK request path. Offline identity/parity tests do not measure hallucination,
calibration or semantic equivalence. Independent integrated conformance, exact-artifact release
validation and authorized live support verification remain separate release gates.
