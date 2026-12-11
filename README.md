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

## Install the evaluation alpha

These commands target the evaluation alpha once it is available in the registries.

| SDK | Install | Guide |
| --- | --- | --- |
| TypeScript · Node.js 23.6+ | `npm install @voidal-ubiety/urim@0.1.0-alpha.1` | [TypeScript](packages/urim-ts/README.md) |
| Python · 3.11+ | `python -m pip install urim==0.1.0a1` | [Python](packages/urim-py/README.md) |

The linked examples run with scripted replies. Both print `billing 1; auth 401 1`: one request selected Billing, then a separate request stopped at HTTP 401. The evaluation covers Jev, OpenAI Decisions, Liquid d1.2 and direct ungrounded Perplexity Decisions with offline fixtures. Live access depends on your provider account.

[Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Apache-2.0 license](LICENSE)

Copyright 2026 David Thomason and Urim contributors.
