# Urim command-line manual

## NAME

urim - generate provider constants and compare decision models on labeled cases

## SYNOPSIS

    urim providers --registry FILE --out FILE
    urim eval compare --decision FILE --cases FILE --out FILE [OPTIONS]
    urim eval inspect --report FILE --case ID
    urim help [COMMAND]
    urim man

Use the CLI from the same installation as
your application. Node requires 23.6 or later. Python requires 3.11 or later.

With the SDK installed in your Node project:

    npx --package=@voidal-ubiety/urim -- urim --help

With the SDK installed in your Python environment:

    python -m urim --help

A Python installation also provides the urim console command. Examples below
use that short name. For Node, replace it with the npx invocation above up
through the word urim. For Python, you can replace it with python -m urim.

## urim providers

Generate typed provider constants from a local registry JSON file.
Choose a separate output file. Urim rejects the registry itself, links to it
and symbolic links to other files.

    urim providers --registry registry.json --out generated/providers.ts

Required options:

    --registry FILE     Read the provider registry from this JSON file.
    --out FILE          Write generated source here. Node generates TypeScript.
                        Python generates Python for a .py filename and
                        TypeScript for other filenames.

Optional:

    --import MODULE     Import tier from MODULE in the generated file.
                        Defaults to @voidal-ubiety/urim for TypeScript and urim for Python.

## urim eval

Use compare to run an experiment. Use inspect to revisit one case in the
resulting JSONL file. Each command has its own --help.

## urim eval compare

Try the same decision and cases against each selected target independently.
The plan schedules one trial per case, target and repeat. Fallback is disabled
so an outage remains attributed to the target that experienced it.

    urim eval compare --decision triage.mts --cases cases.jsonl \
      --recordings replies.jsonl --out reports/triage.jsonl \
      --markdown reports/triage.md

For Python, use --decision triage.py. Supply these three required paths:

    --decision FILE     Load a trusted local module exporting decision and routing.
                        Its top-level code executes. Use .mts on Node or .py on Python.
    --cases FILE        Read one JSON object per line, with a unique caseId,
                        input and optional expected labels keyed by question ID.
    --out FILE          Write the machine-readable plan, trial rows and summary
                        as JSONL. Use this file with eval inspect.

For a Noul, use JSON booleans or the strings `"yes"` and `"no"` in `expected`.
The CLI grades and reports `true` as `"yes"` and `false` as `"no"`. Omit a
question ID to leave it ungraded. Choice and Score require the authored option
or level ID as a string.

    {"caseId":"c01","input":{"text":"I was charged twice."},"expected":{"team":"billing","urgent":false}}

The decision module may also export adapters. Pass the SDK's scoped adapter
instances in an array (TypeScript) or list or tuple (Python). For example,
Gemini uses geminiDecisions({ inputMode: "json-text" }) in TypeScript or
gemini_decisions(input_mode="json-text") in Python. The CLI keeps the stock
adapters and uses explicit adapters for their matching providers. Use adapters
that honor the client-provided transport in replay mode.

Select targets and a transport:

    --providers LIST    Use all configured targets (default), or a comma-separated
                        list of provider IDs or exact tier IDs. A provider ID
                        includes every configured model for that provider.
    --repeats N         Schedule N trials per case and target. Default 1.
    --recordings FILE   Replay saved native replies keyed by caseId, target and
                        one-based repeat. Supply status and body, plus optional
                        elapsedMs. A missing entry yields a missing-recording row.
    --live              Send requests using your configured provider credentials.
                        Choose either --live or --recordings. With neither, the
                        CLI stays offline. Python live mode needs urim[httpx].

Grade and compare:

    --baseline TIER     Compare actions with this exact selected tier ID.
                        Defaults to the first selected target.
    --action QUESTION   Grade this question. Defaults to the first question.
    --action-map FILE   JSON object with id and mapping. Map each option ID of
                        the action question to the action your application takes.
    --mistakes FILE     JSON array of named expected/actual action pairs to count.
    --revision LABEL    Save your experiment revision alongside the input hashes.

Choose what to read:

    --details           Print individual questions, request data and changes in
                        the terminal, with commands to inspect saved cases.
    --markdown FILE     Write a readable report with scores, timing and estimated
                        costs. Find applicable SVG charts beside the Markdown file.

Paths are relative to the directory where you launch the command. Absolute
paths work too. Parent output directories are created as needed. Give JSONL
and Markdown distinct filenames. Keep the charts with the Markdown when sharing.

Urim stages the files before replacing previous reports. If a replacement
fails, it attempts to restore earlier files and remove new ones. If recovery
also fails, the error identifies any retained backup paths.

For the example above, read reports/triage.md, then inspect a case using
reports/triage.jsonl. A case with one observation per model has unmeasured
repeatability. The match rate uses comparable labeled trials. Prices use known
usage and configured rates. The timing summary reports sample count, median
and nearest-rank p95 separately for recorded and measured responses. A response
whose status defines an empty body completes at headers. Otherwise the clock
runs through the end of the body. Unknown durations are excluded.

## urim eval inspect

Read one case from a completed comparison, including its repeats and targets.
Inspection uses the saved report, even if the original run called live providers.
Supply one complete file per run. Inspection checks the plan, trial count and
final summary before printing a case. It rejects joined or truncated reports.

    urim eval inspect --report reports/triage.jsonl --case duplicate-charge

    --report FILE       Required. Read the JSONL produced by eval compare --out.
    --case ID           Required. Match the caseId from your cases file.

Writes the saved case to standard output. No credentials or decision module
are required, and inspection makes zero provider calls.

## urim man

Print this complete manual to standard output. Use a pager for a long session:

    urim man | less
    python -m urim man
    npx --package=@voidal-ubiety/urim -- urim help eval compare

Use urim help COMMAND or append --help or -h to a command for a shorter
reference. On systems with the installed manual directory on MANPATH, use
man 1 urim.

## Exit status

A successful command exits with 0. Usage and command errors exit with 1.
A completed comparison can include mismatches, skips or provider errors.
Read its trial rows to determine what happened in each case.
