# Urim for Python

Define a decision with yes/no, choice, or ordinal questions. Urim selects a tier from your routing policy, makes the request and returns typed answers and an attempt trace.

Python 3.11 or later.

```sh
python -m pip install "urim[httpx]==0.1.0a1"
```

## First decision

The [runnable Python example](https://github.com/voidal-ubiety/urim/blob/main/packages/conformance/first_user.py) declares an application-owned `Queue` enum and an SDK `ChoiceQuestion[Queue]`. It creates a client with a typed `RoutingPolicy` and a scripted HTTP transport. Save it as `first_user.py` and run `python first_user.py`.

The example reads the selected queue from a successful decision.

```python
from urim import read_answer

result = await client.decide(definition, {"text": "I was charged twice."})
if not result.ok:
    raise RuntimeError(f"{result.error.type}: {result.error.message}")

answer = read_answer(result, team)
print(answer.selected_option_id if answer else None)  # billing
```

The standalone example prints `billing 1; auth 401 1`. The second call returns a terminal HTTP 401. Check the credentials before retrying. A missing checked answer on a successful call means the question or its options did not match. `client.explain()` returns a plan without sending a request.

The client also supports grouped choice decisions with `FlowBranch` and `define_decision_flow`. Use the same client to read a typed disposition and the selected path.
See [Decision flows](../DECISIONS.md#decision-flows).

## Evaluate providers

The alpha has offline examples for Jev, OpenAI Decisions, Liquid d1.2 and direct ungrounded Perplexity Decisions. The examples use scripted replies. Live access depends on your provider account.

Set credentials when you create the client. An explicit provider credential overrides its environment value. Create a new client when keys rotate.

The main entry point is `urim`. Install the `httpx` extra for HTTP adapters and the `pydantic` extra to adapt Pydantic input schemas.

Run `python -m urim --help` to see the installed commands. The published alpha includes `providers`. See the [routing guide](https://github.com/voidal-ubiety/urim/blob/main/packages/DECISIONS.md#routing-rules) for typed policies and JSON import.

See [OpenTelemetry tracing](https://github.com/voidal-ubiety/urim/blob/main/packages/TELEMETRY.md) for the optional client integration.

## Alpha.2 source build (`0.1.0a2`)

The source build adds `urim eval compare`, `urim eval inspect`, `urim man` and native image input. See the [CLI manual](src/urim/CLI.md) for examples.

### Question types

```python
from urim import Choice, Noul, QuestionOption, Score, read_answer, read_boolean

team = Choice(
    id="team",
    instructions="Who should handle this?",
    options=(QuestionOption("billing", "Payments"), QuestionOption("support", "Technical help")),
)
urgent = Noul(id="urgent", instructions="Is service blocked?")
impact = Score(
    id="impact",
    instructions="Rate the impact.",
    levels=(QuestionOption("low", "Work can continue"), QuestionOption("high", "Work has stopped")),
)
```

Pass `questions=[team, urgent, impact]` to `define_decision`. After `decide`,
`read_boolean(result, urgent)` returns `True`, `False` or `None` when unanswered.
`read_answer(result, urgent)` keeps the yes/no selection and native probability.

### Choose a model

```python
from urim import Provider, decision_models

models = decision_models(Provider.LIQUID_AI)
```

This source build lists reviewed selectors for the four direct providers. Liquid returns
`d1.2`, `d1.3` and `d1.3-ultra`. Match the exact ID to a routing target and capability
profile for your operation. The list is local and makes no account or availability check.

With the Jev provider from the first example, call `decision_models(provider)` to list the reviewed choices.
For new evaluations we recommend pinning `jev-1.16.0`. Existing applications can
keep `jev-1.14.0` or `jev-1.13.0`. Use the same ID in the definition's tier,
the target ID and the capability profile. Test a new policy and lock separately
against your labeled cases before changing an existing deployment.

The [provider aliases](../contracts/poc-1/README.md#jev-model-selection) `jev-latest` and
`jev-preview` can move. A lock on an alias preserves the requested name.
The served version can change. Record the returned version when comparing confidence thresholds.

An inactive pin, including a fallback, stops the decision with `invalid_definition` before
dispatch. Review the suggested replacement and update your policy explicitly.
Recorded comparisons keep their original selectors.

### Experimental Fastino GLiDE

Import `Provider` from `urim` and `fastino_glide` from `urim.adapters`.
Use `Provider.FASTINO`, model `fastino/GLiDE` and `adapters=[fastino_glide()]` on the client.
Set `FASTINO_API_KEY`. This source adapter handles one named Choice with JSON object state at
[the hosted endpoint](https://docs.fastino.ai/inference/systemone). Confidence is the difference
between the top two probabilities. The reported engine `glide` leaves the serving revision unknown.

### Native image input

Declare the top-level field of the prepared input that contains a PNG or JPEG data URL. The same
argument works on a development DecisionFlow. Use an input schema that accepts the photo field.

```python
import base64

inspection = define_decision(
    contract=decision.contract,
    tiers=decision.tiers,
    input=decision.input,
    questions=decision.questions,
    image_field="photo",
)
photo = "data:image/png;base64," + base64.b64encode(png_bytes).decode("ascii")
result = await client.decide(inspection, {"text": "Inspect the kit", "photo": photo})
```

Use a scoped target for Jev (`jev-1.14.0`, `jev-1.16.0` or `jev-preview`), OpenAI `gpt-6-luna`, or Liquid `d1.2`, `d1.3` or `d1.3-ultra`.
For JPEG bytes, use the prefix `data:image/jpeg;base64,`. For Jev, configure the
[image feature header](../contracts/poc-1/README.md#jev-image-input) on the target and its capability profile.
The SDK sends the image in the provider's native request and preserves the remaining state.
Unsupported targets follow the client's existing unsupported-target policy. A missing or
malformed image returns an input error before sending. External image URLs are unsupported.
