# Compare decision targets

Use an alpha.2 source build that lists `eval compare` in `urim --help`. The published alpha.1 packages lack this command. The [CLI manual](urim-ts/CLI.md) covers both Node and Python.

## Replay a support ticket

Copy the files from [the recorded example](conformance/recorded) into a project with the source build installed. Run either pair of commands from the directory containing `cases.jsonl`. The example uses recorded responses and needs no credentials.

**Node**

```sh
node_modules/.bin/urim eval compare --decision decision.mjs --cases cases.jsonl \
  --recordings replies.jsonl --action urgent --out report.jsonl --markdown report.md
node_modules/.bin/urim eval inspect --report report.jsonl --case c01
```

**Python**

```sh
python -m urim eval compare --decision decision.py --cases cases.jsonl \
  --recordings replies.jsonl --action urgent --out report.jsonl --markdown report.md
python -m urim eval inspect --report report.jsonl --case c01
```

The first case expects the Billing queue and a `no` answer to the urgency question.

```json
{"caseId":"c01","input":{"text":"I was charged twice."},"expected":{"team":"billing","urgent":false}}
```

For a `Noul`, JSON `false` and `true` grade as `"no"` and `"yes"`. Both string labels still work. `Choice` and `Score` take the authored option or level ID as a string. Omit a question from `expected` to leave it ungraded.

The report shows two matches among three comparable answers. The third case deliberately disagrees with the label. The fourth simulates HTTP 401 and has no answer to grade.

## Compare your own models

Export your ordinary `decision` and declarative `routing` policy from a trusted local application module. Use an `.mts` file on Node or a `.py` file in Python. Each declared target needs its existing reviewed capability profile. The comparison executes your module locally, reuses its input schema and questions, and tries each target independently without fallback. Production mode requires a registered lock and does not borrow the app's production registration.

For scoped providers, optionally export an `adapters` array (or a list or tuple in Python) with the same SDK adapter instances used when creating an ordinary client. For example, export `[geminiDecisions({ inputMode: "json-text" })]` from TypeScript or assign `adapters = (gemini_decisions(input_mode="json-text"),)` in Python. Import these factories from `@voidal-ubiety/urim/adapters` or `urim.adapters`. The CLI retains its bundled adapters, binds compact tiers from the authored routing policy, and runs trials independently. Use adapters that honor the client-provided transport in replay mode.

```sh
urim eval compare --decision triage.mts --cases cases.jsonl \
  --providers all --recordings native.jsonl --repeats 2 \
  --out artifacts/triage.jsonl --markdown artifacts/triage.md
```

Use a comma-separated list of provider IDs or exact tier IDs to select a subset. Selecting a provider includes every configured model for that provider. The first selected tier is the default baseline. Use `--baseline <tier-id>` to select another.

Each line of `cases.jsonl` has a unique case ID, an input, and optional expected option IDs keyed by question. A case without labels still contributes to coverage, observed selections and agreement.

```json
{"caseId":"duplicate-charge","input":{"text":"I was charged twice."},"expected":{"team":"billing"}}
```

Each native recording has `caseId`, the exact `target` tier ID, one-based `repeat`, HTTP `status` and JSON `body`. An optional `elapsedMs` records time through the completed response body. Keep recorded responses and decision inputs in local artifacts appropriate for their contents.

To call providers, explicitly replace `--recordings` with `--live`. Live calls use the normal provider environment variables. Python live comparisons require the existing `urim[httpx]` extra. A skip, missing credential, or absent recording appears independently on its target's row.

## Read the report

- JSONL contains the planned targets, one trial row per case, target and repeat, and a summary. Each trial holds the checked answer alongside native evidence, requested and returned model IDs, transport count and one usage and estimate record for any dispatched request.
- Use `--action <question-id>` to select the application action question. The default grader compares its option IDs. An optional `--action-map` JSON file has an `id` and a complete `mapping` from that question's option IDs to application actions. An optional `--mistakes` JSON file contains rules such as `[{"name":"refund_misroute","expected":"refund_review","actual":"troubleshoot"}]`.
- `--markdown` writes the report and any applicable SVGs beside it. Dataset charts use labeled action match rate over comparable trials. Only targets with complete price coverage and a comparable labeled trial get a dataset point. The per-question charts plot numeric native values against a priced request. The tables retain unknowns, selections and exclusions.
- Response-time summaries use completed responses and keep recorded samples separate from measured live requests. A response with no body by HTTP status completes at headers. When a body is expected, timing requires reading it to EOF. The median uses the midpoint of the middle values for an even sample and p95 uses nearest rank. A replay's local wall clock is shown separately in the terminal.
- Prices are estimates using a rate table in the routing policy. Cost totals show how many requests could be priced. Provider-returned model IDs are displayed verbatim and an independently unavailable revision remains unknown.

Use `--details` for terminal question outcomes, baseline changes, repeat frequencies and saved-case commands. You can inspect a saved case even when its original run used live mode. The command only reads the report and uses the saved measurements.

```sh
urim eval inspect --report artifacts/triage.jsonl --case duplicate-charge
```

Pass `--revision` to label the authored version in the report. The plan also records hashes of the module file and the input files read by the CLI.
