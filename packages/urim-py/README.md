# Urim for Python

Define a decision with yes/no, choice, or ordinal questions. Urim selects a tier from your routing policy, makes the request and returns typed answers and an attempt trace.

Python 3.11 or later.

The version below is the alpha.2 release candidate.

```sh
python -m pip install "urim[httpx]==0.1.0a2"
```

## First decision

The [runnable Python example](https://github.com/voidal-ubiety/urim/blob/main/packages/conformance/first_user.py) declares an application-owned `Queue` enum and an SDK `ChoiceQuestion[Queue]`. It creates a client with a typed `RoutingPolicy` and a scripted HTTP transport. Save it as `first_user.py` and run `python first_user.py`.

The example reads the selected queue from a successful decision.

```python
from urim import read_answer

result = await client.decide(definition, {"text": "I was charged twice."})
if not result.ok:
    raise result.error

answer = read_answer(result, team)
print(answer.selected_option_id if answer else None)  # billing
```

The standalone example prints `billing 1; auth 401 1`. Its second invocation demonstrates terminal authentication failure. `client.explain()` returns a plan without sending a request.

The current source also supports grouped choice decisions with `FlowBranch` and `define_decision_flow`. Use the same client to read a typed disposition and the selected path.
See [Decision flows](../DECISIONS.md#decision-flows).

## Evaluate providers

The alpha has offline examples for Jev, OpenAI Decisions, Liquid d1.2 and direct ungrounded Perplexity Decisions. The examples use scripted replies. Live access depends on your provider account.

Set credentials when you create the client. An explicit provider credential overrides its environment value. Create a new client when keys rotate.

The main entry point is `urim`. Install the `httpx` extra for HTTP adapters and the `pydantic` extra to adapt Pydantic input schemas.

Run `python -m urim --help` to list the commands in your installation. Builds with the comparison CLI and manual also support `python -m urim eval compare --help` and `python -m urim man`. Read the [CLI manual](src/urim/CLI.md) for options and examples. See the [routing guide](https://github.com/voidal-ubiety/urim/blob/main/packages/DECISIONS.md#routing-rules) for typed policies and JSON import.

See [OpenTelemetry tracing](https://github.com/voidal-ubiety/urim/blob/main/packages/TELEMETRY.md) for the optional client integration.

### Native image input (alpha.2 candidate)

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

Use a scoped target for Jev `jev-preview`, OpenAI `gpt-6-luna`, or Liquid `d1.2`.
For JPEG bytes, use the prefix `data:image/jpeg;base64,`. For Jev, configure the
[image feature header](../contracts/poc-1/README.md#jev-image-input) on the target and its capability profile.
The SDK sends the image in the provider's native request and preserves the remaining state.
Unsupported targets follow the client's existing unsupported-target policy. A missing or
malformed image returns an input error before sending. External image URLs are unsupported.
