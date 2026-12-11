# Urim for TypeScript

Define a decision with yes/no, choice, or ordinal questions. Urim selects a tier from your routing policy, makes the request and returns typed answers and an attempt trace.

Node.js 23.6 or later.

```sh
npm install @voidal-ubiety/urim@0.1.0-alpha.1
```

## First decision

The [runnable TypeScript example](https://github.com/voidal-ubiety/urim/blob/main/packages/conformance/first-user.mts) declares an application-owned `Queue` enum and an SDK `ChoiceQuestion<Queue>`. It creates a client with a typed `RoutingPolicy` and a scripted fetch. Save it as `first-user.mts` in your project, then compile and run it.

```sh
npm install --save-dev typescript @types/node
npx tsc --strict --module NodeNext --target ES2022 first-user.mts
node first-user.mjs
```

The example reads the selected queue from a successful decision.

```ts
import { readAnswer } from "@voidal-ubiety/urim";

const result = await client.decide(definition, { text: "I was charged twice." });
if (!result.ok) throw result.error;

const queue = readAnswer(result, team)?.selectedOptionId;
console.log(queue); // billing
```

The standalone example prints `billing 1; auth 401 1`. Its second invocation demonstrates terminal authentication failure. `client.explain()` returns a plan without sending a request.

The current source also supports grouped choice decisions with `FlowBranch` and `defineDecisionFlow`. Use the same client to read a typed disposition and the selected path.
See [Decision flows](../DECISIONS.md#decision-flows).

## Evaluate providers

The alpha has offline examples for Jev, OpenAI Decisions, Liquid d1.2 and direct ungrounded Perplexity Decisions. The examples use scripted replies. Live access depends on your provider account.

Set credentials when you create the client. An explicit provider credential overrides its environment value. Create a new client when keys rotate.

The main entry point is `@voidal-ubiety/urim`. Optional adapters are in `@voidal-ubiety/urim/adapters` and optional Zod support is in `@voidal-ubiety/urim/zod`.

Run `npx urim --help` for the `providers` command, which generates constants from a registry JSON file. See the [routing guide](https://github.com/voidal-ubiety/urim/blob/main/packages/DECISIONS.md#routing-rules) for typed policies and JSON import.

See [OpenTelemetry tracing](https://github.com/voidal-ubiety/urim/blob/main/packages/TELEMETRY.md) for the optional client integration.
