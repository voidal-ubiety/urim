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

Run `urim --help` or `python -m urim --help` for the `providers` command, which generates constants from a registry JSON file. See the [routing guide](https://github.com/voidal-ubiety/urim/blob/main/packages/DECISIONS.md#routing-rules) for typed policies and JSON import.

See [OpenTelemetry tracing](https://github.com/voidal-ubiety/urim/blob/main/packages/TELEMETRY.md) for the optional client integration.
