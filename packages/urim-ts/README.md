# urim

A typed client for system-1 decision APIs: define a decision once, call it across providers,
and get every answer back with its confidence, the tier that served it and a stable envelope.

**Status:** alpha (0.0.1-alpha.1). The API may change, and it has not been tested against live providers yet. Node.js 23.6 or later.

```sh
npm install @voidal-ubiety/urim@alpha   # alpha: pass the tag
```

## Quickstart (offline)

This runs without a network or API key: `fakeProvider` from `urim` scripts the provider's reply.

```js
import { createClient, defineDecision, tier, noul, fakeProvider } from "@voidal-ubiety/urim";

// OpenAI publishes no model version, so "0.0.0" is a placeholder.
const openai = tier({ provider: "openai", model: "gpt-6-luna", version: "0.0.0", camp: "decisions", questionTypes: ["noul"] });

const triage = defineDecision({
  contract: "incident-triage@1.0.0",
  tiers: [openai],
  // Any { parse, toJSONSchema } works; `zodSchema` from "@voidal-ubiety/urim/zod" adapts a Zod schema.
  input: { parse: (value) => ({ ok: true, value }), toJSONSchema: () => ({ type: "object" }) },
  questions: { page: noul("Should someone be paged right now?", { yes: "Active customer impact", no: "No impact" }) },
  failover: { on: ["timeout", "provider_unavailable"] },
  thresholds: {},
});

// Offline: a scripted provider stands in for the network. For real calls use `openaiDecisions()` from "@voidal-ubiety/urim/adapters".
const provider = fakeProvider({
  [openai.id]: [{ body: { model: "gpt-6-luna", answers: [{ type: "predicate", name: "page", probability: 0.95 }] } }],
});
const result = await createClient({ adapters: [provider] }).decide(triage, { report: "checkout API returns 500s" });
console.log(result.ok ? result.value.page : result.error.type);
```

It prints the answer: `value: 'yes'`, `confidence: 0.9` and where the confidence came from.

Entry points: `urim` (core), `urim/adapters` (network adapters, opt-in), `urim/zod` (Zod v4 input schemas,
optional peer) and `urim/testing`. The `urim` CLI (`npx urim --help`) emits contract files.

## Camps
The wire format is chosen by request **body**, not URL path (`src/descriptors.ts`):

| Provider | Body camp | URL | Auth env |
|---|---|---|---|
| OpenAI | decisions | `https://api.openai.com/v1/decisions` | `OPENAI_API_KEY` (Bearer) |
| Perplexity | systemone | `https://api.perplexity.ai/v1/decisions` | `PERPLEXITY_API_KEY` |
| Inception | systemone | `https://api.inceptionlabs.ai/v1/decisions` | `INCEPTION_API_KEY` |
| Microsoft | systemone | `{endpoint}/providers/microsoft/v1/systemone` | `AZURE_API_KEY` (`api-key`) or Entra Bearer |
| Cloudflare | systemone | `…/accounts/{account_id}/ai/run/@cf/cloudflare/{model}` | `CLOUDFLARE_AUTH_TOKEN` |
| Liquid | systemone | `https://api.liquid.ai/decisions/v1/systemone` | `LIQUID_API_KEY` |
| Fastino | systemone | `https://api.fastino.ai/v1/systemone` | `FASTINO_API_KEY` (`X-API-Key`) |

## Real adapters (opt-in)
Two adapters ship, one per request format (`systemone` and `decisions`), and only via the subpath import:

```ts
import { createClient } from "@voidal-ubiety/urim";
import { openaiDecisions } from "@voidal-ubiety/urim/adapters";
const client = createClient({ adapters: [openaiDecisions()], env: process.env });
```

The credential is read from the named env var at send time and never logged. A missing key fails as `auth`
before any request. Tests use a mocked `fetch`; no live call has been made from this package.

## Confidence
- systemone noul and decisions predicate: the normalized formula `(p_max − 1/n)/(1 − 1/n)`, n = 2, computed client-side.
- choice/score: the vendor's own `confidence`, passed through. OpenAI's formula is undocumented.
- Every answer says which: `confidenceSource: "native" | "urim_derived" | null`.

## Cost
Estimated only: input tokens × a dated price per 1M (output free). See `test/fixtures/prices.vendor-2026-10-28.json`.
Before a call, the budget skip estimates input tokens as the UTF-8 byte length of the encoded JSON body
(unverified, conservative heuristic) and reports `costSource: "estimated_pre_call"` in `explain()`.

## Development

```sh
npm run typecheck   # tsc, strict
npm test            # node:test, no network
```

Vendor facts come from public vendor docs, checked 2026-10-28 EDT.

## Unreleased SDK changes

Use an ordered `questions` array with `defineDecision` and give `UrimClient` a routing
policy. Each compact tier's provider and model match an exact tier ID in that policy. The
scoped capability profile controls eligibility for the endpoint and question kinds.

```ts
const client = new UrimClient({ routing, credentials });
const result = await client.decide(triageTicket, { text: "I was charged twice." }, {
  routingContext: { callsPerMinute: 499 },
});
```

The ordered client snapshots each configured adapter's environment key at construction. A
provider-keyed `credentials` entry takes precedence. Omit `env` to read from the host, or pass
`env: {}` to supply an empty environment. Create a new client to pick up rotated keys. A missing
or invalid HTTP key produces `auth` before sending the request. Check the reported provider
environment variable or the explicit override.

The full [offline triage example](../conformance/consumer.mts) prints `billing 1`.
Use [routing rules](../DECISIONS.md#routing-rules) to select a scoped target from `routingContext`.
The client has built-in HTTP adapters for its two native camps. Pass `adapters` to register a
custom adapter and use its provider ID in the tier and capability profile. `Provider` names
identify providers. A scoped profile establishes model and endpoint eligibility.
Existing record-style definitions still work with `createClient`.

`UrimClient.explain()` returns an `ExecutionPlan` from the package root. On success its
steps have type `PlanStep`, with a string tier ID in `step.tier`. The published alpha's
root `PlanStep` describes the legacy planner and has a `Tier` object in `step.tier`.
For code that still uses the legacy planner, get its step type from `Plan["steps"][number]`.

From source, the ordered client can route text binary, choice, and ordinal decisions through
`Provider.LiquidAI` with selector `d1.2`, a scoped capability profile, and `LIQUID_API_KEY`.
The Liquid path has been tested with mocked HTTP. Live qualification is pending.

For Perplexity Decider from source, use `Provider.Perplexity`, a scoped `pplx-decider-v1.3` tier,
and `PERPLEXITY_API_KEY`. The ordered path covers ungrounded binary, choice, and ordinal
decisions. Use the versioned selector for version-specific routing. The result records the
provider's reported model separately, and live qualification is pending.

For an existing SageMaker Strands Decider endpoint, supply an AWS SDK Runtime client to
`sagemakerDecider` from `@voidal-ubiety/urim/adapters`. Use the adapter's `endpoint` in
the scoped routing target for `Provider.AWS`, and set the tier model to the expected
container model ID. Set a stable non-secret `deploymentId` for the AWS account and approved
deployment revision. The AWS SDK handles SigV4 and refreshable credentials.

```ts
import { InvokeEndpointCommand, SageMakerRuntimeClient } from "@aws-sdk/client-sagemaker-runtime";
import { sagemakerDecider } from "@voidal-ubiety/urim/adapters";

const region = "us-east-1";
const runtime = new SageMakerRuntimeClient({ region, maxAttempts: 1 });
const adapter = sagemakerDecider({
  region,
  endpointName: "existing-strands-endpoint",
  deploymentId: "my-account/strands-deployment-1",
  invokeEndpoint: (request, { signal }) =>
    runtime.send(new InvokeEndpointCommand(request), { abortSignal: signal }),
});
```

Pass `adapter` in the ordered client's `adapters` list. This source integration has passed
mocked replay. Live qualification is pending.

For Gemini Decisions, register `geminiDecisions({ inputMode: "json-text" })` from
`@voidal-ubiety/urim/adapters`. Use a scoped `Provider.Google` tier with model
`gemini-decision-1`, API version `v1beta`, and Google's [Decisions endpoint][gemini-endpoint].
The adapter sends object state as deterministic JSON text. Set `GOOGLE_API_KEY` or
`GEMINI_API_KEY`. A client credential override takes precedence, followed by the Google key.
Whole-request safety blocks return `refused` and stop routing. Native binary confidence is
available in a captured raw reply. Live qualification is pending.

[gemini-endpoint]: https://aistudio.google.com/api-reference/decisions/create-decision

For Cloudflare Workers AI, supply your Cloudflare account ID and set `CLOUDFLARE_AUTH_TOKEN`
to an API token scoped to Workers AI on that account.

```ts
import { cloudflareClef } from "@voidal-ubiety/urim/adapters";

const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
if (!accountId) throw new Error("Set CLOUDFLARE_ACCOUNT_ID");
const adapter = cloudflareClef({ accountId });
```

Register `adapter` in `UrimClient`. Use `adapter.endpoint` in the routing target and capability
profile with `Provider.Cloudflare`, `clef-flash`, and API version `v4`. The source integration
covers JSON object input and binary, choice, and ordinal decisions over REST. Live qualification
is pending. See [Cloudflare's model page](https://developers.cloudflare.com/workers-ai/models/clef-flash/)
and the [Apache-2.0 model license](https://huggingface.co/Cloudflare/clef-flash/blob/main/LICENSE).

For Microsoft-Decision-1.1 on an existing Foundry resource, set `AZURE_API_KEY` and supply
the resource URL and deployment name.

```ts
import { microsoftDecisions } from "@voidal-ubiety/urim/adapters";

const adapter = microsoftDecisions({
  resourceEndpoint: "https://my-resource.services.ai.azure.com",
  deployment: "support-triage",
});
```

Register it in `UrimClient` and use `adapter.endpoint`, `Provider.Microsoft`, the deployment
name, and API version `v1` in the scoped routing target. For Entra, set `auth: "entra"` and
supply either `getToken(scope, signal)` or `AZURE_ENTRA_TOKEN`. An explicit
`credentials.microsoft` override wins, including an empty override. A token source
receives the Azure Cognitive Services scope on each attempt. This source integration
covers JSON object state and rejects image references such as `image:photo.png` and
`[photo]`. Live qualification is pending. [Microsoft Foundry guide][foundry-decisions]

[foundry-decisions]: https://learn.microsoft.com/en-us/azure/foundry/foundry-models/how-to/use-foundry-models-microsoft-decision

Jev supports separate yes and no criteria for a binary question. For an OpenAI Decisions tier,
write a self-contained predicate in `instructions`. The client rejects separate criteria for
that tier before sending a request.

### Repeated decisions

With one healthy tier, two identical calls make two HTTP sends, one per call. This holds for sequential
calls and for calls started together.

```ts
await Promise.all([
  client.decide(triageTicket, ticket),
  client.decide(triageTicket, ticket),
]);
```

One invocation can also make two sends when a provider returns HTTP 529 and the configured fallback
succeeds. Each new invocation starts its own attempt history. The execution lock hash identifies the
configuration, and the offline test gets equal answers from a fixed mock reply. An application retry
can incur another provider charge.

The following behavior is available when building from this source checkout. The quickstart above targets the published `0.0.1-alpha.1` package.

Known transport failures follow the configured typed fallback policy; cancellation and the total
deadline remain bounded. See [transport behavior and limits](../TRANSPORT.md) for the conservative
classifications and observed-metadata rules. No automatic adapter retry loop is added.

For ordered requests and inspectable named-metric quality fallback, see the explicit
[V2 development client](../DECISIONS.md#explicit-development-client-and-quality-fallback). It preserves the
legacy client defaults. SDK production admission requires reviewed [V2 execution locks and explicit
registrations](../IDENTITY.md); independent conformance/release/live support remains separate.

See [cost and time semantics](../COSTS.md) for the V1 per-attempt estimate cap and explicit V2
total known-estimate mode, unknown prices and per-target allocations. Neither mode guarantees a provider invoice.

### Typed ordered questions

Import `Question`, `BinaryQuestion`, `ChoiceQuestion`, and `OrdinalQuestion` as types from
`@voidal-ubiety/urim`. Use `BinaryCriteria` for separate yes/no descriptions where supported.
Give a choice `options` and an ordinal question `levels`. To keep application IDs typed,
declare your options with a string enum and check the question with `satisfies ChoiceQuestion<Queue>`.
After `await client.decide(...)`, pass the original question to `readAnswer(result, question)`.
It checks the outcome kind and matches the returned ID against the declared options or levels.
An ordinal selection can be null while its native score is still numeric.
