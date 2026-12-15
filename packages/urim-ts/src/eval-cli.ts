import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { sha256 } from "./canonical.ts";
import {
  actionGrader,
  analyzeActions,
  datasetComparison,
  groupTrials,
  inspectCommand,
  latencySummary,
  mistakeRules,
  optionIds,
} from "./eval-analysis.ts";
import { isRecord } from "./camps/shared.ts";
import { validateOutputs } from "./cli-files.ts";
import type { CliIo } from "./cli.ts";
import { addDecimal, decimal } from "./cost.ts";
import { defineOrderedDecision, type ResolvedDefinition } from "./decision-definition.ts";
import type { DecisionResult } from "./decision-types.ts";
import { renderMarkdown } from "./eval-report.ts";
import { UrimError } from "./errors.ts";
import { isCount, isJsonValue } from "./validation.ts";
import type { DecisionAdapter } from "./execution.ts";
import { bindOrderedDefinition, defaultOrderedAdapters, UrimClient } from "./ordered-client.ts";
import { nativeQuestionKind } from "./request.ts";
import { checkedAnswer, type Question } from "./question.ts";
import { recordedTransport } from "./recorded-transport.ts";
import { RoutingPolicy } from "./routing-policy.ts";
import type { RoutingTarget } from "./routing.ts";
import type { Usage } from "./types.ts";
import { QuestionKind } from "./vocabulary.ts";

type Labels = Record<string, string>;
type Case = {
  caseId: string;
  input: unknown;
  expected: Labels | null;
};
type Recording = {
  status: number;
  body: unknown;
  elapsedMs: number | null;
};
type Model = {
  requested: string;
  returned: string | null;
  resolved: string | null;
};
type UsageCounts = Pick<Usage, "inputTokens" | "outputTokens">;
type TrialKey = [string, number];
type Scoped = { target: RoutingTarget; decision: ResolvedDefinition };
type TrialStatus = "answered" | "error" | "skipped" | "missing_recording" | "missing_credentials";

export const evalUsage =
  "  urim eval compare --decision <file> --cases <cases.jsonl> --out <report.jsonl> [--providers all|<providers-or-tier-ids>] [--recordings <native.jsonl> | --live] [--repeats <n>] [--details] [--markdown <report.md>] [--baseline <target>] [--action <question-id>] [--action-map <grader.json>] [--mistakes <rules.json>] [--revision <revision>]";
export const inspectUsage = "  urim eval inspect --report <report.jsonl> --case <caseId>";

function flags(args: readonly string[]) {
  const switches = new Set(["--live", "--details"]);
  const values = new Set([
    "--decision",
    "--cases",
    "--out",
    "--providers",
    "--recordings",
    "--repeats",
    "--markdown",
    "--baseline",
    "--action",
    "--action-map",
    "--mistakes",
    "--revision",
  ]);
  const flags = new Map<string, string>();
  for (let index = 0; index < args.length; index++) {
    const flag = args[index]!;
    if (flags.has(flag) || (!values.has(flag) && !switches.has(flag)))
      throw new Error("unknown or repeated option");
    const value = switches.has(flag) ? "" : args[++index];
    if (value === undefined || (!switches.has(flag) && (!value || value.startsWith("--"))))
      throw new Error("missing option value");
    flags.set(flag, value);
  }

  const decision = flags.get("--decision"),
    cases = flags.get("--cases"),
    out = flags.get("--out");
  const recordings = flags.get("--recordings"),
    live = flags.has("--live");
  const repeatText = flags.get("--repeats") ?? "1";
  const repeats = Number(repeatText);
  if (
    !decision ||
    !cases ||
    !out ||
    (live && recordings !== undefined) ||
    !/^[1-9][0-9]*$/.test(repeatText) ||
    !Number.isSafeInteger(repeats)
  ) {
    throw new Error(
      "expected decision, cases, output, positive repeats and at most one transport mode",
    );
  }
  const markdown = flags.get("--markdown"),
    mistakes = flags.get("--mistakes"),
    actionMap = flags.get("--action-map");
  validateOutputs(out, [decision, cases, recordings, mistakes, actionMap], markdown);
  return {
    decision,
    cases,
    out,
    markdown,
    recordings,
    live,
    repeats,
    mistakes,
    actionMap,
    action: flags.get("--action"),
    baseline: flags.get("--baseline"),
    revision: flags.get("--revision") ?? null,
    providers: flags.get("--providers") ?? "all",
    details: flags.has("--details"),
  };
}

function parseLine(line: string, kind: string, number: number) {
  let row: unknown;
  try {
    row = JSON.parse(line);
  } catch {
    throw new Error(`${kind} line ${number}: invalid JSON`);
  }
  if (!isRecord(row) || !isJsonValue(row))
    throw new Error(`${kind} line ${number}: expected a JSON object`);
  return row;
}

function jsonl(text: string, kind: string) {
  return text.split(/\r?\n/).flatMap((line, i) => line.trim() ? [parseLine(line, kind, i + 1)] : []);
}

export function caseRows(text: string, questions: readonly Question[]): Case[] {
  const labels = new Map(questions.map((question) => [
    question.id,
    { kind: question.kind, ids: new Set(optionIds(question)) },
  ] as const));
  const caseIds = new Set<string>();

  function expectedLabels(caseId: string, value: unknown): Labels | null {
    if (value === null) return null;
    const invalid = `case ${caseId}: expected labels must use authored question and option IDs`;
    const entries = isRecord(value) ? Object.entries(value) : [];
    if (!entries.length) throw new Error(invalid);

    return Object.fromEntries(entries.map(([id, label]) => {
      const question = labels.get(id);
      if (question?.kind === QuestionKind.Noul && typeof label === "boolean") {
        return [id, label ? "yes" : "no"];
      }
      if (typeof label !== "string" || !question?.ids.has(label)) throw new Error(invalid);
      return [id, label];
    }));
  }

  return jsonl(text, "cases").map(({ caseId, input, expected = null }) => {
    if (typeof caseId !== "string" || !caseId.trim() || caseIds.has(caseId) || input === undefined) {
      throw new Error("each case needs a unique caseId and input");
    }
    caseIds.add(caseId);
    return {
      caseId,
      input,
      expected: expectedLabels(caseId, expected),
    };
  });
}

const bodylessStatus = (status: number) => status === 204 || status === 205 || status === 304;

const recordingKey = (caseId: string, target: string, repeat: number) =>
  JSON.stringify([caseId, target, repeat]);

function recordingsByKey(text: string): Map<string, Recording> {
  const recordings = new Map<string, Recording>();
  for (const { caseId, target, repeat, status, body, elapsedMs = null } of jsonl(
    text,
    "recordings",
  )) {
    if (
      typeof caseId !== "string" ||
      !caseId.trim() ||
      typeof target !== "string" ||
      !target.trim() ||
      typeof repeat !== "number" ||
      !Number.isSafeInteger(repeat) ||
      repeat < 1 ||
      typeof status !== "number" ||
      !Number.isInteger(status) ||
      status < 200 ||
      status > 599 ||
      body === undefined ||
      (bodylessStatus(status) && body !== null) ||
      (elapsedMs !== null &&
        (typeof elapsedMs !== "number" || !Number.isFinite(elapsedMs) || elapsedMs < 0))
    )
      throw new Error("invalid native recording");
    const key = recordingKey(caseId, target, repeat);
    if (recordings.has(key)) throw new Error("duplicate native recording");
    recordings.set(key, {
      status,
      body,
      elapsedMs,
    });
  }
  return recordings;
}

function comparisonAdapters(value: unknown): readonly DecisionAdapter[] {
  if (value == null) return defaultOrderedAdapters();
  const isAdapter = (adapter: unknown): adapter is DecisionAdapter =>
    isRecord(adapter) && typeof adapter.provider === "string" && adapter.provider.length > 0 &&
    typeof adapter.sendCompiled === "function";
  if (!Array.isArray(value) || !value.every(isAdapter))
    throw new Error("adapters must be an array of SDK adapters");
  return [...value, ...defaultOrderedAdapters()];
}

function scopedTargets(
  decision: ResolvedDefinition,
  routing: RoutingPolicy,
  selection: string,
): Scoped[] {
  const requested = selection === "all" ? [] : selection.split(",").map((value) => value.trim());
  const matches = (target: RoutingTarget, query: string) =>
    query === target.tierId || query === target.capability?.provider;
  if (requested.some((query) => !routing.targets.some((target) => matches(target, query))))
    throw new Error("unknown provider or tier ID");

  const result = routing.targets
    .filter((target) => !requested.length || requested.some((query) => matches(target, query)))
    .map((target) => {
      const tiers = decision.tiers.filter((tier) => tier.id === target.tierId);
      if (
        tiers.length !== 1 ||
        target.capability == null ||
        !target.capability.provider ||
        !target.capability.model
      ) {
        throw new Error(`expected one declared tier for routing target ${target.tierId}`);
      }
      return { target, decision: { ...decision, tiers } };
    });
  if (result.length === 0) throw new Error("no configured targets");
  return result;
}

function requestCost(
  prices: RoutingPolicy["cost"],
  tierId: string,
  usage: UsageCounts,
) {
  const table = prices?.prices;
  const rate = table && Object.hasOwn(table.entries, tierId) ? table.entries[tierId] : undefined;
  const priceTable =
    table == null
      ? null
      : {
          id: table.id,
          asOf: table.asOf,
          url: table.url,
        };
  const base = {
    currency: rate?.currency ?? prices?.currency ?? null,
    priceTable,
    priceSource: rate?.source ?? null,
    perCall: rate?.perCall ?? null,
    perMInputTokens: rate?.perMInputTokens ?? null,
    perMOutputTokens: rate?.perMOutputTokens ?? null,
  };
  const unknown = (reason: string) => ({
    ...base,
    amount: null,
    source: null,
    reason,
  });
  if (!rate) return unknown("missing_price");
  if (rate.perCall !== undefined)
    return {
      ...base,
      amount: decimal(rate.perCall),
      source: "estimated_per_call",
      reason: null,
    };
  if (usage.inputTokens === null || usage.outputTokens === null) return unknown("missing_usage");
  if (
    (usage.inputTokens > 0 && rate.perMInputTokens == null) ||
    (usage.outputTokens > 0 && rate.perMOutputTokens == null)
  )
    return unknown("missing_rate");
  const amount =
    (usage.inputTokens * (rate.perMInputTokens ?? 0) +
      usage.outputTokens * (rate.perMOutputTokens ?? 0)) /
    1_000_000;
  return Number.isFinite(amount)
    ? {
        ...base,
        amount: decimal(amount),
        source: "estimated_from_usage",
        reason: null,
      }
    : unknown("unrepresentable_cost");
}

async function trial(
  { target, decision }: Scoped,
  policy: RoutingPolicy,
  mode: "dev" | "prod",
  adapters: readonly DecisionAdapter[],
  test: Case,
  repeat: number,
  live: boolean,
  recording: Recording | undefined,
) {
  const { tierId, capability } = target;

  let transportCalls = 0;
  let elapsedMs: number | null = recording?.elapsedMs ?? null;
  const liveTransport: typeof fetch = async (url, init) => {
    transportCalls++;
    const started = performance.now();
    const response = await globalThis.fetch(url, init);
    const complete = () => {
      elapsedMs = Math.round(performance.now() - started);
    };
    if (bodylessStatus(response.status)) {
      complete();
      return response;
    }
    if (response.body === null) return response;

    // The adapter keeps its bounded reader. Record completion only when it drains to EOF.
    const body = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({ flush: complete }),
    );
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
  let result: DecisionResult | undefined;
  try {
    const client = new UrimClient({
      mode,
      adapters,
      routing: {
        ...policy,
        targets: [target],
        on: [],
        selection: {
          rules: [],
          otherwise: tierId,
          onFailure: [],
        },
        skipUnsupported: true,
      },
      fetch: live
        ? liveTransport
        : recordedTransport(
            recording && new Response(bodylessStatus(recording.status) ? null : JSON.stringify(recording.body), {
              status: recording.status,
              headers: { "content-type": "application/json" },
            }),
            () => transportCalls++,
          ),
      ...(live ? {} : { env: {}, credentials: { [capability!.provider]: "offline-replay" } }),
    });

    if (!live && recording === undefined) {
      const plan = client.explain(decision, structuredClone(test.input));
      if (!plan.ok || plan.steps[0]?.action !== "call")
        result = await client.decide(decision, structuredClone(test.input));
    } else {
      result = await client.decide(decision, structuredClone(test.input));
    }
  } catch (error) {
    if (!(error instanceof UrimError)) throw error;
    result = {
      ok: false,
      envelope: null,
      attempts: [],
      error: { type: error.type, message: error.message },
    };
  }

  const outcomes = new Map(result?.envelope?.outcomes.map(outcome => [outcome.id, outcome]));
  const questions = decision.questions.map((question) => {
    const outcome = outcomes.get(question.id);
    const checked = result?.ok ? checkedAnswer(outcome, question) : undefined;
    const answer =
      outcome?.status === "answered" || outcome?.status === "abstained" ? outcome.answer : null;
    const selected = checked?.selectedOptionId ?? null;
    const expected =
      test.expected !== null && Object.hasOwn(test.expected, question.id)
        ? test.expected[question.id]!
        : null;
    return {
      id: question.id,
      text: question.instructions,
      kind: question.kind,
      nativeKind: nativeQuestionKind(capability!.family, question.kind),
      labels:
        question.kind === "binary"
          ? [
              { id: "yes", description: question.criteria?.yes ?? null },
              { id: "no", description: question.criteria?.no ?? null },
            ]
          : question.kind === "choice"
            ? question.options
            : question.levels,
      status: outcome?.status ?? "missing",
      reason: outcome !== undefined && outcome.status !== "answered" ? outcome.reason : null,
      nativeValue: answer?.nativeValue ?? null,
      selected,
      expected,
      match: expected === null || selected === null ? null : expected === selected,
      confidence: answer?.confidence ?? null,
      distribution: answer?.distribution ?? null,
    };
  });
  const checked = questions.filter((question) => question.selected !== null);
  const observed: Labels | null = checked.length
    ? Object.fromEntries(checked.map((question) => [question.id, question.selected!]))
    : null;
  const comparable =
    test.expected !== null &&
    questions.filter((q) => q.expected !== null).every((q) => q.match !== null);
  const usage = {
    inputTokens: result?.envelope?.usage.inputTokens ?? null,
    outputTokens: result?.envelope?.usage.outputTokens ?? null,
  };
  const attempts = (result?.attempts ?? []).map((attempt) => ({
    tier: attempt.tier,
    outcome: attempt.outcome,
    adapterEntered: attempt.timing?.dispatchStarted ?? false,
    status: attempt.error?.status ?? null,
  }));
  const error = result?.error;
  let status: TrialStatus = "error";
  if (result === undefined) status = "missing_recording";
  else if (result.ok && observed !== null) status = "answered";
  else if (
    result.routing?.skipped.some((skip) => skip.tierId === tierId) ||
    attempts.some((attempt) => ["skipped_unsupported", "skipped_budget"].includes(attempt.outcome))
  )
    status = "skipped";
  else if (
    error?.type === "auth" &&
    transportCalls === 0 &&
    error.message.startsWith("missing credential:")
  )
    status = "missing_credentials";

  const model: Model = result?.envelope?.modelIdentity ?? {
    requested: capability!.model,
    returned: null,
    resolved: null,
  };
  return {
    type: "trial",
    caseId: test.caseId,
    repeat,
    target: tierId,
    provider: capability!.provider,
    model,
    status,
    expected: test.expected,
    observed,
    match: comparable ? questions.filter((q) => q.expected !== null).every((q) => q.match) : null,
    complete: checked.length === decision.questions.length,
    error: error == null ? null : { code: error.type, status: error.status ?? null },
    attempts,
    questions,
    transportCalls,
    liveSends: live ? transportCalls : 0,
    fallback: result?.envelope?.fallback !== null && result?.envelope?.fallback !== undefined,
    request:
      transportCalls === 0
        ? null
        : {
            model,
            usage,
            cost: requestCost(policy.cost, tierId, usage),
            timing: {
              elapsedMs,
              source:
                elapsedMs === null
                  ? null
                  : live
                    ? ("live_measured" as const)
                    : ("recorded" as const),
            },
          },
  };
}

export type Trial = Awaited<ReturnType<typeof trial>>;

const ratio = (part: number, whole: number) => (whole === 0 ? null : part / whole);

export function summarizeTarget(
  { target }: Scoped,
  own: readonly Trial[],
  cases: readonly Case[],
  repeats: number,
) {
  const byCase = new Map<string, Trial[]>();
  for (const row of own) {
    if (!row.complete) continue;
    const group = byCase.get(row.caseId);
    if (group) group.push(row);
    else byCase.set(row.caseId, [row]);
  }

  const count = (status: TrialStatus) => own.filter((row) => row.status === status).length;
  const answered = count("answered");
  const labeledComparable = own.filter((row) => row.match !== null).length;
  const exactMatches = own.filter((row) => row.match === true).length;
  const complete = cases
    .map((test) => byCase.get(test.caseId) ?? [])
    .filter((group) => group.length === repeats);
  const variedCases = complete
    .filter((group) => new Set(group.map((row) => JSON.stringify(row.observed))).size > 1)
    .map((group) => group[0]!.caseId);
  const revisions = new Map<string | null, TrialKey[]>();
  for (const row of own) {
    const returned = row.model.returned;
    const keys = revisions.get(returned) ?? [];
    keys.push([row.caseId, row.repeat]);
    revisions.set(returned, keys);
  }
  return {
    target: target.tierId,
    provider: target.capability!.provider,
    requestedModel: target.capability!.model,
    returnedModels: Array.from(revisions, ([id, keys]) => ({
      id,
      trials: keys.length,
      keys,
    })),
    distinctSelections: new Set(
      own.filter((row) => row.observed !== null).map((row) => JSON.stringify(row.observed)),
    ).size,
    aliasDrift: Array.from(revisions.keys()).filter((id) => id !== null).length > 1,
    unknownVersionTrials: own.filter((row) => row.model.resolved === null).length,
    planned: own.length,
    answered,
    error: count("error"),
    skipped: count("skipped"),
    missingRecording: count("missing_recording"),
    missingCredentials: count("missing_credentials"),
    coverage: ratio(answered, own.length),
    labeledPlanned: own.filter((row) => row.expected !== null).length,
    labeledComparable,
    exactMatches,
    exactMatchRate: ratio(exactMatches, labeledComparable),
    completeRepeatCases: complete.length,
    variedRepeatCases: variedCases.length,
    variedCases,
    estimatedCost: summarizeCost(own),
  };
}

function summarizeCost(rows: readonly Trial[]) {
  const totals = new Map<string, string>();
  let knownRequests = 0,
    unknownRequests = 0;
  for (const row of rows) {
    if (row.request === null) continue;
    const { currency, amount } = row.request.cost;
    if (amount === null || currency === null) unknownRequests++;
    else {
      knownRequests++;
      totals.set(currency, addDecimal(totals.get(currency) ?? "0", amount));
    }
  }
  return {
    totals: Array.from(totals, ([currency, amount]) => ({ currency, amount })),
    knownRequests,
    unknownRequests,
  };
}

function summarizePair(left: string, right: string, byTarget: ReadonlyMap<string, Trial[]>) {
  const leftRows = byTarget.get(left)!;
  const rightRows = byTarget.get(right)!;
  const disagreementKeys: TrialKey[] = [],
    excludedKeys: TrialKey[] = [],
    agreedWrongKeys: TrialKey[] = [];
  const comparableCases = new Set<string>();
  let comparablePairs = 0,
    labeledComparablePairs = 0,
    agreedAndBothCorrect = 0;
  for (const [index, a] of leftRows.entries()) {
    const b = rightRows[index]!;
    if (!b || a.caseId !== b.caseId || a.repeat !== b.repeat)
      throw new Error("comparison trials are out of order");
    const key: TrialKey = [a.caseId, a.repeat];
    if (!a.complete || !b.complete) {
      excludedKeys.push(key);
      continue;
    }
    comparablePairs++;
    comparableCases.add(a.caseId);
    if (a.match !== null && b.match !== null) labeledComparablePairs++;
    if (JSON.stringify(a.observed) !== JSON.stringify(b.observed)) disagreementKeys.push(key);
    else if (a.match === false && b.match === false) agreedWrongKeys.push(key);
    else if (a.match === true && b.match === true) agreedAndBothCorrect++;
  }
  return {
    left,
    right,
    scheduledPairs: leftRows.length,
    comparablePairs,
    agreements: comparablePairs - disagreementKeys.length,
    disagreements: disagreementKeys.length,
    disagreementRate: ratio(disagreementKeys.length, comparablePairs),
    labeledComparablePairs,
    agreedAndBothCorrect,
    agreedAndBothWrong: agreedWrongKeys.length,
    distinctComparableCases: comparableCases.size,
    disagreementKeys,
    excludedKeys,
    agreedWrongKeys,
  };
}

export async function compareProviders(args: readonly string[], io: CliIo): Promise<number> {
  const options = flags(args);
  const module = await import(pathToFileURL(resolve(options.decision)).href).catch(() => {
    throw new Error("could not load the authored decision module");
  });
  if (!isRecord(module.decision) || !Array.isArray(module.decision.questions))
    throw new Error("decision module must export an ordered decision");
  const decision = defineOrderedDecision(
    module.decision as Parameters<typeof defineOrderedDecision>[0],
  );
  const routing = RoutingPolicy.fromJSON(module.routing);
  const mode = module.clientMode ?? "dev";
  if (mode !== "dev" && mode !== "prod") throw new Error("invalid clientMode");
  const adapters = comparisonAdapters(module.adapters);
  const targets = scopedTargets(bindOrderedDefinition(decision, routing), routing, options.providers);
  const [decisionSource, casesSource, recordingsSource, mistakeSource, graderSource] =
    await Promise.all([
      io.readText(options.decision),
      io.readText(options.cases),
      options.recordings === undefined ? Promise.resolve("") : io.readText(options.recordings),
      options.mistakes === undefined ? Promise.resolve("[]") : io.readText(options.mistakes),
      options.actionMap === undefined ? Promise.resolve(undefined) : io.readText(options.actionMap),
    ]);
  const cases = caseRows(casesSource, decision.questions);
  if (cases.length === 0) throw new Error("at least one case is required");
  const recordings = recordingsByKey(recordingsSource);
  const question =
    options.action === undefined
      ? decision.questions[0]
      : decision.questions.find((question) => question.id === options.action);
  if (question === undefined) throw new Error("expected an authored action question");
  const baseline =
    options.baseline === undefined
      ? targets[0]
      : targets.find(({ target }) => target.tierId === options.baseline);
  if (baseline === undefined) throw new Error("baseline must be a selected tier ID");
  const grader = actionGrader(graderSource, question);
  const rules = mistakeRules(mistakeSource, grader);
  const planned = cases.length * targets.length * options.repeats;
  if (!Number.isSafeInteger(planned))
    throw new Error("planned trial count exceeds the safe integer range");
  const plan = {
    type: "plan",
    mode: options.live ? "live" : "replay",
    contract: decision.contract,
    cases: cases.length,
    repeats: options.repeats,
    planned,
    evidence: {
      revision: options.revision,
      decisionSha256: sha256(decisionSource),
      casesSha256: sha256(casesSource),
      recordingsSha256: options.recordings === undefined ? null : sha256(recordingsSource),
      mistakesSha256: options.mistakes === undefined ? null : sha256(mistakeSource),
      actionMapSha256: graderSource === undefined ? null : sha256(graderSource),
    },
    targets: targets.map(({ target }) => ({
      id: target.tierId,
      provider: target.capability!.provider,
      requestedModel: target.capability!.model,
    })),
  };
  io.out(
    `${plan.mode} | ${plan.planned} trials (${plan.cases} cases x ${targets.length} targets x ${plan.repeats} repeats)`,
  );
  plan.targets.forEach((target) =>
    io.out(`  ${target.id} | ${target.provider} | ${target.requestedModel}`),
  );

  const rows: Trial[] = [];
  const replayStarted = performance.now();
  for (let repeat = 1; repeat <= options.repeats; repeat++) {
    for (const test of cases) {
      for (const target of targets) {
        const recorded = recordings.get(recordingKey(test.caseId, target.target.tierId, repeat));
        rows.push(await trial(target, routing, mode, adapters, test, repeat, options.live, recorded));
      }
    }
  }
  const replayWallMs = options.live ? null : Math.round(performance.now() - replayStarted);
  const byTarget = groupTrials(plan.targets.map(target => target.id), rows);
  const actions = analyzeActions(byTarget, baseline.target.tierId, question.id, grader, rules);
  const summaries = targets.map((target) => ({
    ...summarizeTarget(target, byTarget.get(target.target.tierId)!, cases, options.repeats),
    latency: latencySummary(byTarget.get(target.target.tierId)!),
  }));
  const summary = {
    type: "summary",
    planned: plan.planned,
    answered: rows.filter((row) => row.status === "answered").length,
    error: rows.filter((row) => row.status === "error").length,
    skipped: rows.filter((row) => row.status === "skipped").length,
    missingRecording: rows.filter((row) => row.status === "missing_recording").length,
    missingCredentials: rows.filter((row) => row.status === "missing_credentials").length,
    fallbacks: rows.filter((row) => row.fallback).length,
    liveSends: rows.reduce((count, row) => count + row.liveSends, 0),
    estimatedCost: summarizeCost(rows),
    action: actions,
    dataset: datasetComparison(actions, summaries),
    latency: latencySummary(rows),
    targets: summaries,
    pairs: plan.targets.flatMap(({ id }, index) =>
      plan.targets.slice(index + 1).map((other) => summarizePair(id, other.id, byTarget)),
    ),
  };
  const files = new Map<string, Iterable<string>>();
  if (options.markdown !== undefined) {
    const rendered = renderMarkdown(
      options.markdown,
      options.out,
      plan.mode,
      rows,
      summary,
      routing.targets.map((target) => ({
        provider: target.capability?.provider,
        tierId: target.tierId,
      })),
    );
    for (const [name, text] of rendered) files.set(name, [text]);
  }

  function* jsonLines() {
    yield JSON.stringify(plan) + "\n";
    for (const row of rows) yield JSON.stringify(row) + "\n";
    yield JSON.stringify(summary) + "\n";
  }

  files.set(options.out, jsonLines());
  await io.publish(files);

  for (const target of summary.targets) {
    const returned = target.returnedModels
      .map((model) => `${model.id ?? "unknown"} (${model.trials})`)
      .join(", ");
    io.out(
      `${target.target} | answered ${target.answered}/${target.planned} | exact ${target.exactMatches}/${target.labeledComparable} | returned ${returned} | unknown revision ${target.unknownVersionTrials}${target.aliasDrift ? " | alias drift" : ""}`,
    );
  }
  for (const pair of summary.pairs)
    io.out(
      `${pair.left} vs ${pair.right} | disagree ${pair.disagreements}/${pair.comparablePairs} comparable (${pair.scheduledPairs} scheduled)`,
    );
  io.out(
    `Action #${summary.action.id} | grade ${summary.action.grader} | baseline ${summary.action.baseline}`,
  );
  for (const target of summary.action.targets)
    io.out(
      `  ${target.target} | action matches ${target.matches}/${target.comparable} comparable of ${target.labeled} labeled`,
    );
  for (const row of summary.action.comparisons)
    io.out(
      `  vs baseline ${row.target} | ${Object.entries(row.counts)
        .map(([grade, count]) => `${grade} ${count}`)
        .join(", ")}`,
    );
  for (const row of summary.dataset)
    io.out(
      `  ${row.target} | price coverage ${row.pricedRequests}/${row.caseTrials} | per 1,000 ${row.estimatePer1000 ?? "unknown"} ${row.currency ?? ""}`.trimEnd(),
    );
  io.out("Response time ms | completed bodies | median midpoint | p95 nearest rank");
  for (const population of summary.latency.populations)
    io.out(
      `  ${population.source} full body ms | n=${population.n} | median ${population.medianMs ?? "unknown"} | p95 ${population.p95Ms ?? "unknown"}`,
    );
  if (replayWallMs !== null) io.out(`Local replay wall time: ${replayWallMs} ms`);
  if (options.details) {
    for (const test of cases) io.out(inspectCommand(options.out, test.caseId));
    for (const result of summary.action.targets) {
      for (const repeat of result.repeats)
        io.out(`  ${result.target} ${repeat.caseId} repeats ${JSON.stringify(repeat)}`);
      for (const mistake of result.mistakes)
        io.out(`  ${result.target} mistake ${JSON.stringify(mistake)}`);
    }
    for (const result of summary.action.comparisons)
      for (const change of result.changes) {
        io.out(`  ${result.target} baseline diff ${JSON.stringify(change)}`);
      }
    for (const row of rows) {
      io.out(
        `${row.caseId} #${row.repeat} | ${row.target} | ${row.status} | ${row.model.returned ?? "unknown model"} | revision ${row.model.resolved ?? "unknown"}`,
      );
      for (const question of row.questions) io.out(`  ${question.id} ${JSON.stringify(question)}`);
      if (row.request !== null) io.out(`  request ${JSON.stringify(row.request)}`);
    }
  }
  return 0;
}

// Inspection loads only the saved JSONL observations. It never imports the decision or opens a transport.
export async function inspectEvaluation(args: readonly string[], io: CliIo): Promise<number> {
  const [first, a, second, b] = args;
  const report = first === "--report" ? a : second === "--report" ? b : undefined;
  const id = first === "--case" ? a : second === "--case" ? b : undefined;
  if (args.length !== 4 || !report || !id) throw new Error("expected --report and --case");

  const lines = io.readLines ? io.readLines(report) : (await io.readText(report)).split("\n");
  const invalid = "expected one complete comparison with a plan, its trials and a final summary";
  const saved: Record<string, unknown>[] = [];
  let plan: Record<string, unknown> | undefined;
  let trials = 0;
  let complete = false;
  let number = 0;

  for await (const line of lines) {
    number++;
    if (!line.trim()) continue;
    const row = parseLine(line, "report", number);
    if (complete) throw new Error(invalid);

    if (!plan) {
      if (
        row.type !== "plan" ||
        (row.mode !== "live" && row.mode !== "replay") ||
        !isRecord(row.evidence) ||
        !isCount(row.planned)
      ) {
        throw new Error(invalid);
      }
      plan = row;
    } else if (row.type === "trial" && typeof row.caseId === "string" && row.caseId.trim()) {
      trials++;
      if (row.caseId === id) saved.push(row);
    } else if (row.type === "summary" && row.planned === trials && plan.planned === trials) {
      complete = true;
    } else {
      throw new Error(invalid);
    }
  }

  if (!complete || !plan) throw new Error(invalid);
  if (!saved.length) throw new Error("case not present in a saved evaluation");

  io.out(
    JSON.stringify({
      type: "saved_case",
      caseId: id,
      evidence: plan.evidence,
      originalMode: plan.mode,
      liveSends: 0,
    }),
  );
  saved.forEach((row) => io.out(JSON.stringify(row)));
  return 0;
}
