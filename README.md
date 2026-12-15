<picture>
  <source media="(max-width: 600px)" srcset="assets/brand/urim-readme-header-mobile.svg">
  <img src="assets/brand/urim-readme-header.svg" alt="Urim — Define once. Decide with confidence. A client library for decision models in TypeScript and Python." width="1040">
</picture>

# Urim

Ask a yes/no, choice, or score question about application data. Urim runs the decision through your configured model tiers and returns the answer, its confidence, and the tier that served it.

## Install the published alpha.1

| SDK | Install | Guide |
| --- | --- | --- |
| TypeScript · Node.js 23.6+ | `npm install @voidal-ubiety/urim@0.1.0-alpha.1` | [TypeScript](packages/urim-ts/README.md) |
| Python · 3.11+ | `python -m pip install "urim[httpx]==0.1.0a1"` | [Python](packages/urim-py/README.md) |

Try the [TypeScript](packages/conformance/first-user.mts) or [Python](packages/conformance/first_user.py) ticket router without an API key. Both print `billing 1; auth 401 1`. The first scripted request selects Billing. The second stops at HTTP 401.

## Preview alpha.2 from source

Alpha.2 is unpublished. Try [`urim eval compare`](packages/CLI-EVAL.md#replay-a-support-ticket) with the source builds (`0.1.0-alpha.2` and `0.1.0a2`). The published CLI includes `providers`.

The source builds also add [`Choice`, `Noul` and `Score`](packages/DECISIONS.md#question-types) and native image input.

| Source guide | TypeScript | Python |
| --- | --- | --- |
| Choose a model | [decisionModels](packages/urim-ts/README.md#choose-a-model) | [decision_models](packages/urim-py/README.md#choose-a-model) |
| Public SDK exports | [index.ts](packages/urim-ts/src/index.ts) | [__init__.py](packages/urim-py/src/urim/__init__.py) |
| Routing and fallback | [routing-policy.ts](packages/urim-ts/src/routing-policy.ts) | [routing.py](packages/urim-py/src/urim/routing.py) |

[Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Apache-2.0 license](LICENSE)

Copyright 2026 David Thomason and Urim contributors.
