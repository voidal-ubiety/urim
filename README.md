<picture>
  <source media="(max-width: 600px)" srcset="assets/brand/urim-readme-header-mobile.svg">
  <img src="assets/brand/urim-readme-header.svg" alt="Urim — Define once. Decide with confidence. A client library for decision models in TypeScript and Python." width="1040">
</picture>

# Urim

Ask a yes/no, choice, or score question about application data. Urim runs the decision through your configured model tiers and returns the answer, its confidence, and the tier that served it.

## Explore the current SDK source

Follow the same support-ticket decision in [TypeScript](packages/conformance/first-user.mts) and [Python](packages/conformance/first_user.py). Each example defines its own support queues, selects `Billing` from a scripted reply, and shows what the caller receives when authentication fails.

| What to read | TypeScript | Python |
| --- | --- | --- |
| Public SDK exports | [index.ts](packages/urim-ts/src/index.ts) | [__init__.py](packages/urim-py/src/urim/__init__.py) |
| Routing policy, including initial selection and fallback | [routing-policy.ts](packages/urim-ts/src/routing-policy.ts) | [routing.py](packages/urim-py/src/urim/routing.py) |

The examples above target the source in this repository. The registry versions below have their own quickstarts.

## Install the published alpha

The published alpha is for offline evaluation. The quickstarts use a scripted provider and run without an API key.

| SDK | Install | Quickstart |
| --- | --- | --- |
| TypeScript · Node.js 23.6+ | `npm install @voidal-ubiety/urim@0.0.1-alpha.1` | [TypeScript example](packages/urim-ts/README.md#quickstart-offline) |
| Python · 3.11+ | `python -m pip install urim==0.0.1a1` | [Python example](packages/urim-py/README.md#quickstart-offline) |

## Try an incident decision

Should an on-call engineer be paged about a checkout failure? This JavaScript example uses a scripted reply with a probability of 0.95. For a binary answer, Urim converts that probability to a confidence of 0.9.

```js
import { createClient, defineDecision, fakeProvider, noul, tier } from "@voidal-ubiety/urim";

const demo = tier({
  provider: "openai", model: "demo", version: "1", camp: "decisions", questionTypes: ["noul"],
});

const triage = defineDecision({
  contract: "incident-triage@1.0.0",
  tiers: [demo],
  input: {
    parse: value => ({ ok: true, value }),
    toJSONSchema: () => ({ type: "object" }),
  },
  questions: {
    page: noul("Page the on-call engineer?", { yes: "Customers are affected", no: "No customer impact" }),
  },
  failover: { on: [] },
  thresholds: {},
});

const answers = [{ type: "predicate", name: "page", probability: 0.95 }];
const provider = fakeProvider({ [demo.id]: [{ body: { model: "demo", answers } }] });
const client = createClient({ adapters: [provider] });

const result = await client.decide(triage, { report: "Customers cannot check out" });
if (!result.ok) throw result.error;
console.log(result.value.page.value, result.value.page.confidence); // yes 0.9
```

[Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Apache-2.0 license](LICENSE)

Copyright 2026 David Thomason and Urim contributors.
