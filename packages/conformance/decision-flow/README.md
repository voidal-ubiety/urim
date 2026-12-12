# Installed DecisionFlow contract tests

The refund graph has three unique questions. The refund branch and the payment branch without a stolen card share the same destination node. A changed-account refund packs all three questions in one request, follows two answers locally and returns `manual_review` as a successful disposition.

## Proposed package-root API

- TypeScript imports `FlowBranch`, `defineDecisionFlow` and `UrimClient` from `@voidal-ubiety/urim`. `new FlowBranch<Answer, Disposition>({ question, cases })` binds the keys in `cases` to the authored `ChoiceQuestion<Answer>`. Each value is another branch or a member of the application's disposition enum.
- Python imports `FlowBranch`, `define_decision_flow` and `UrimClient` from `urim`. `FlowBranch[Answer, Disposition](question=question, cases=cases)` binds those same roles. The runtime checks that every declared option has exactly one branch in both languages.
- Construct the flow with `{ contract, input, tiers, start }` or the corresponding Python keyword arguments. Use the same `client.decide(flow, input)` call as an ordinary decision. Success adds the typed `disposition` and an ordered `path` of named question/selected-option records alongside the accepted envelope and actual attempts. Failure uses the ordinary error branch. The no-send `client.explain(flow, input)` adds ordered `packedQuestionIds` / `packed_question_ids` on a successful plan.
- One outer routing policy governs the complete flow. Each eligible attempt receives the same ordered full group and input. An eligible 503 can retry the whole group within the remaining caller deadline. A 401 is terminal. An incapable tier can be skipped before a send under the configured policy.

The fixtures use scripted provider responses and synthetic capacity. Count unique compatible questions on one known input separately from graph depth. Shared nodes count once. A truly data-dependent input requires another stage. Graph cycles are invalid and the first slice has no approved numeric nesting cutoff. A flow replay lock needs to bind the root and ordered question bindings, edges, terminal dispositions and resolver semantics. Identical provider request bytes alone cannot establish flow identity.

## Clean package replay

Copy both consumers, the wrong-domain probes and `refund.json` into an empty directory. Install the intended local npm archive and wheel. Use Node 26 with TypeScript 5.9 and Node types, and Python 3.11 and 3.13 with mypy and httpx. The positive consumers must type-check and run. The wrong-domain probes must report the mixed enum in both ports. TypeScript must also reject a missing case statically. Both runtimes must reject an incomplete declaration and a cyclic graph before dispatch.

```sh
tsc --strict --exactOptionalPropertyTypes --noUncheckedIndexedAccess --target es2022 --module NodeNext --types node consumer.mts
node consumer.mjs
tsc --strict --exactOptionalPropertyTypes --noUncheckedIndexedAccess --target es2022 --module NodeNext --types node --noEmit wrong-domain.mts
python -m mypy --strict consumer.py
python consumer.py
python -m mypy --strict wrong_domain.py
```

Run the independently frozen case matrix with the same installed files by passing
`--oracle path/to/uri95-refund-oracle.json` to each consumer. It emits JSON with observed
paths, dispatch bytes, accepted attempt, skip records and deadline. The file is supplied
separately and checked by SHA-256. Use `--option-change`, `--evidence` or `--fallback` for a
focused compiler check. `--identity` verifies zero production flow sends under a reused
ordinary lock, with the unchanged development flow and ordinary production decision as positive controls.

On a distribution with no DecisionFlow API the strict checks and both entry points fail at the root exports. Compile the TypeScript consumer with `--noCheck` if you also need to observe the Node import error on that baseline. The ordinary single-question consumer is the unchanged-behavior control.
