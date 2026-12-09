# urim

A typed client for system-1 decision APIs: define a decision once, call it across providers,
and get every answer back with its confidence, the tier that served it and a stable envelope.
The Python package matches the `urim` npm package byte for byte on canonical JSON, contract hashes and envelopes.

**Status:** alpha (0.0.1a1). The API may change, and it has not been tested against live providers yet. Python 3.11 or later, no runtime dependencies.

```sh
pip install --pre urim      # core (alpha: needs --pre)
pip install "urim[httpx]"   # network adapters
pip install "urim[pydantic]" # Pydantic v2 input schemas
```

## Quickstart (offline)

This runs without a network or API key: `fake_provider` from `urim.testing` scripts the provider's reply.

```python
import asyncio

from urim import create_client, define_decision, json_schema_adapter, noul, tier
from urim.testing import fake_provider

# OpenAI publishes no model version, so "0.0.0" is a placeholder.
openai = tier(provider="openai", model="gpt-6-luna", version="0.0.0", camp="decisions", question_types=["noul"])

triage = define_decision(
    contract="incident-triage@1.0.0",
    tiers=[openai],
    # json_schema_adapter(schema, validate); `pydantic_schema` adapts a Pydantic model (extra: urim[pydantic]).
    input=json_schema_adapter({"type": "object"}, lambda value: []),
    questions={"page": noul("Should someone be paged right now?", yes="Active customer impact", no="No impact")},
    failover_on=["timeout", "provider_unavailable"],
)

# Offline: a scripted provider stands in for the network. For real calls use `openai_decisions()` from urim.adapters.
provider = fake_provider(
    {
        openai.id: [
            {"body": {"model": "gpt-6-luna", "answers": [{"type": "predicate", "name": "page", "probability": 0.95}]}}
        ]
    }
)


async def main() -> None:
    result = await create_client(adapters=[provider]).decide(triage, {"report": "checkout API returns 500s"})
    print(result.value["page"] if result.ok else result.error.type)


asyncio.run(main())
```

It prints the answer: `value='yes'`, `confidence=0.9` and where the confidence came from.

## What's included
- define, emit, canonical JSON and sha256 contract hashes
- the async client: `create_client(...)`, `await client.decide(...)`, `explain`, `flush`
- `urim.testing` (`fake_provider`)
- lock parse/serialize (`parse_lock`, `serialize_lock`), fit math and `run_fit`
- httpx adapters in `urim.adapters`, one per request format (`systemone` and `decisions`, e.g. `openai_decisions`)
- the `urim emit|fit|providers` CLI, also `python -m urim`, with the same exit codes and bytes as the npm package

Casing: the Python API is snake_case. All JSON is camelCase. The mapping lives only in `urim/boundary.py`.
Credentials are read from the `env` you pass (no default), at send time, and never logged.

Hooks: `on_settled` and `on_hook_error` run as asyncio tasks after `decide()` returns. `await client.flush()`
waits for them. Tasks still pending when the event loop ends are lost, so call `flush()` before shutdown.

## Development

Parity: `../shared-fixtures/*.vectors.json` are generated from the TypeScript package and both test suites
assert against them. `bash ../check.sh` runs pytest, `ruff check`, `ruff format --check` and `mypy --strict`,
plus the TypeScript tests and `tsc`.

    python -m pytest            # pydantic tests skip if it is not installed


## Unreleased SDK changes

Use an ordered `questions` sequence with `define_decision` and give `UrimClient` a
routing policy. Each compact tier's provider and model match an exact tier ID in that policy.
The scoped capability profile controls eligibility for the endpoint and question kinds.

```python
client = UrimClient(routing=routing, credentials=credentials)
result = await client.decide(triage_ticket, {"text": "I was charged twice."}, routing_context={"callsPerMinute": 499})
```

The ordered client snapshots each configured adapter's environment key at construction. A
provider-keyed `credentials` entry takes precedence. Omit `env` to read from the host, or pass
`env={}` to supply an empty environment. Create a new client to pick up rotated keys. A missing
or invalid HTTP key produces `auth` before sending the request. Check the reported provider
environment variable or the explicit override.

The full [offline triage example](../conformance/consumer.py) prints `billing 1` and uses the
optional `httpx` adapter. Use [routing rules](../DECISIONS.md#routing-rules) to select a scoped target from
`routing_context`. Supply `adapters` to register a custom adapter and use its
provider ID in the tier and capability profile. The `Provider` enum identifies providers.
A scoped profile establishes model and endpoint eligibility. Existing mapping-style definitions
still work with `create_client`.

`UrimClient.explain()` returns an `ExecutionPlan` from the package root. On success its
steps have type `PlanStep`, with a string tier ID in `step.tier`. Code that uses the legacy
planner can still import its step type from `urim.types`.

From source, the ordered client can route text binary, choice, and ordinal decisions through
`Provider.LIQUID_AI` with selector `d1.2`, a scoped capability profile, and `LIQUID_API_KEY`.
The Liquid path has been tested with mocked HTTP. Live qualification is pending.

For Perplexity Decider from source, use `Provider.PERPLEXITY`, a scoped `pplx-decider-v1.3` tier,
and `PERPLEXITY_API_KEY`. The ordered path covers ungrounded binary, choice, and ordinal
decisions. Use the versioned selector for version-specific routing. The result records the
provider's reported model separately, and live qualification is pending.

For an existing SageMaker Strands Decider endpoint, supply a boto3 Runtime client to
`sagemaker_decider` from `urim.adapters`. Use the adapter's `endpoint` in the scoped routing
target for `Provider.AWS`, and set the tier model to the expected container model ID. Set a
stable non-secret `deployment_id` for the AWS account and approved deployment revision.
Boto3 handles SigV4 and refreshable credentials.

```python
import boto3
from botocore.config import Config
from urim.adapters import sagemaker_decider

region = "us-east-1"
runtime = boto3.client("sagemaker-runtime", region_name=region, config=Config(retries={"total_max_attempts": 1}))
adapter = sagemaker_decider(
    region=region,
    endpoint_name="existing-strands-endpoint",
    deployment_id="my-account/strands-deployment-1",
    invoke_endpoint=lambda request, _: runtime.invoke_endpoint(**request),
)
```

Pass `adapter` in the ordered client's `adapters` list. A boto3 invocation may continue
after the caller's local deadline. This source integration has passed mocked replay.
Live qualification is pending.

For Gemini Decisions, register `gemini_decisions(input_mode="json-text")` from
`urim.adapters`. Use a scoped `Provider.GOOGLE` tier with model `gemini-decision-1`,
API version `v1beta`, and Google's [Decisions endpoint][gemini-endpoint]. The adapter sends
object state as deterministic JSON text. Set `GOOGLE_API_KEY` or `GEMINI_API_KEY`. A client
credential override takes precedence, followed by the Google key. Whole-request safety blocks
return `refused` and stop routing. Native binary confidence is available in a captured raw
reply. Live qualification is pending.

[gemini-endpoint]: https://aistudio.google.com/api-reference/decisions/create-decision

For Cloudflare Workers AI, supply your Cloudflare account ID and set `CLOUDFLARE_AUTH_TOKEN`
to an API token scoped to Workers AI on that account. Install the `httpx` extra for REST.

```python
from os import environ
from urim.adapters import cloudflare_clef

adapter = cloudflare_clef(account_id=environ["CLOUDFLARE_ACCOUNT_ID"])
```

Register `adapter` in `UrimClient`. Use `adapter.endpoint` in the routing target and capability
profile with `Provider.CLOUDFLARE`, `clef-flash`, and API version `v4`. The source integration
covers JSON object input and binary, choice, and ordinal decisions over REST. Live qualification
is pending. See [Cloudflare's model page](https://developers.cloudflare.com/workers-ai/models/clef-flash/)
and the [Apache-2.0 model license](https://huggingface.co/Cloudflare/clef-flash/blob/main/LICENSE).

For Microsoft-Decision-1.1 on an existing Foundry resource, install the `httpx` extra, set
`AZURE_API_KEY`, and supply the resource URL and deployment name.

```python
from urim.adapters import microsoft_decisions

adapter = microsoft_decisions(
    resource_endpoint="https://my-resource.services.ai.azure.com",
    deployment="support-triage",
)
```

Register it in `UrimClient` and use `adapter.endpoint`, `Provider.MICROSOFT`, the deployment
name, and API version `v1` in the scoped routing target. For Entra, set `auth="entra"` and
supply either an async `get_token(scope, cancel)` function or `AZURE_ENTRA_TOKEN`. An explicit
`credentials["microsoft"]` override wins, including an empty override. A token source
receives the Azure Cognitive Services scope on each attempt. This source integration covers
JSON object state and rejects image references such as `image:photo.png` and `[photo]`.
Live qualification is pending. [Microsoft Foundry guide][foundry-decisions]

[foundry-decisions]: https://learn.microsoft.com/en-us/azure/foundry/foundry-models/how-to/use-foundry-models-microsoft-decision

Jev supports separate yes and no criteria for a binary question. For an OpenAI Decisions tier,
write a self-contained predicate in `instructions`. The client rejects separate criteria for
that tier before sending a request.

### Repeated decisions

With one healthy tier, two identical calls make two HTTP sends, one per call. This holds for sequential
calls and for calls started together.

```python
await asyncio.gather(
    client.decide(triage_ticket, ticket),
    client.decide(triage_ticket, ticket),
)
```

One invocation can also make two sends when a provider returns HTTP 529 and the configured fallback
succeeds. Each new invocation starts its own attempt history. The execution lock hash identifies the
configuration, and the offline test gets equal answers from a fixed mock reply. An application retry
can incur another provider charge.

The following behavior is available when building from this source checkout. The quickstart above targets the published `0.0.1a1` package.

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

Import `Question`, `BinaryQuestion`, `BinaryCriteria`, `ChoiceQuestion`, and
`OrdinalQuestion` from `urim`. Construct a `ChoiceQuestion[Queue]` with `options=`
or an `OrdinalQuestion[Level]` with `levels=`, using tuples of `QuestionOption` values.
Use `BinaryCriteria(yes=..., no=...)` where a binary provider supports separate criteria.
After `await client.decide(...)`, pass the original question to `read_answer(result, question)`.
It matches the returned ID to the original enum member. An ordinal selection can be
`None` while its native score is still numeric.
