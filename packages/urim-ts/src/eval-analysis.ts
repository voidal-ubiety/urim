import { isRecord } from "./camps/shared.ts";
import { decimalV2 } from "./cost.ts";
import type { Trial } from "./eval-cli.ts";
import type { Question } from "./question.ts";

export function optionIds(question: Question): readonly string[] {
  if (question.kind === "binary") return ["yes", "no"];
  return (question.kind === "choice" ? question.options : question.levels).map(
    (option) => option.id,
  );
}

type Grader = { id: string; mapping: Record<string, string> };
export function actionGrader(text: string | undefined, question: Question): Grader {
  const options = optionIds(question);
  if (text === undefined)
    return { id: "exact_option_id", mapping: Object.fromEntries(options.map((id) => [id, id])) };
  const value: unknown = JSON.parse(text);
  if (
    !isRecord(value) ||
    typeof value.id !== "string" ||
    !value.id.trim() ||
    !isRecord(value.mapping) ||
    Object.keys(value.mapping).length !== options.length ||
    options.some(
      (id) =>
        !Object.hasOwn(value.mapping as object, id) ||
        typeof (value.mapping as Record<string, unknown>)[id] !== "string" ||
        !(value.mapping as Record<string, string>)[id]!.trim(),
    )
  )
    throw new Error("action map must name every authored option");
  return { id: value.id, mapping: value.mapping as Record<string, string> };
}

type Mistake = {
  name: string;
  expected: string;
  actual: string;
};
export function mistakeRules(text: string, grader: Grader): Mistake[] {
  const value: unknown = JSON.parse(text);
  const ids = new Set(Object.values(grader.mapping));
  if (
    !Array.isArray(value) ||
    value.some(
      (row) =>
        !isRecord(row) ||
        typeof row.name !== "string" ||
        !row.name.trim() ||
        typeof row.expected !== "string" ||
        typeof row.actual !== "string" ||
        !ids.has(row.expected) ||
        !ids.has(row.actual) ||
        row.expected === row.actual,
    )
  )
    throw new Error("mistakes must name valid and distinct expected and actual action IDs");
  const rules = (value as Mistake[]).map(({ name, expected, actual }) => ({
    name,
    expected,
    actual,
  }));
  if (
    new Set(rules.map((rule) => rule.name)).size !== rules.length ||
    new Set(rules.map((rule) => JSON.stringify([rule.expected, rule.actual]))).size !== rules.length
  ) {
    throw new Error("mistake names and rule pairs must be unique");
  }
  return rules;
}

const key = (row: Trial) => JSON.stringify([row.caseId, row.repeat]);

export function analyzeActions(
  rows: readonly Trial[],
  targets: readonly string[],
  baseline: string,
  actionId: string,
  grader: Grader,
  rules: Mistake[],
) {
  const action = (row: Trial) => {
    const { expected, selected } = row.questions.find((question) => question.id === actionId)!;
    return {
      expected: expected === null ? null : grader.mapping[expected]!,
      selected: selected === null ? null : grader.mapping[selected]!,
    };
  };
  const base = new Map(rows.filter((row) => row.target === baseline).map((row) => [key(row), row]));
  const comparisons = targets
    .filter((target) => target !== baseline)
    .map((target) => {
      const counts = {
        improved: 0,
        regressed: 0,
        stayed_wrong: 0,
        unchanged: 0,
        noncomparable: 0,
      };
      const changes = rows
        .filter((row) => row.target === target)
        .map((row) => {
          const before = action(base.get(key(row))!).selected;
          const { expected, selected: after } = action(row);
          const disposition =
            expected === null || before === null || after === null
              ? "noncomparable"
              : before === expected
                ? after === expected
                  ? "unchanged"
                  : "regressed"
                : after === expected
                  ? "improved"
                  : "stayed_wrong";
          counts[disposition]++;
          return {
            caseId: row.caseId,
            repeat: row.repeat,
            expected,
            before,
            after,
            changed: before === null || after === null ? null : before !== after,
            disposition,
          };
        });
      return {
        target,
        counts,
        changes,
      };
    });

  const aggregates = targets.map((target) => {
    const own = rows.filter((row) => row.target === target);
    const cases = new Map<
      string,
      {
        scheduled: number;
        observed: number;
        actions: Map<string, number>;
      }
    >();
    let labeled = 0,
      comparable = 0,
      matches = 0;
    const mistakes = rules.map((rule) => ({
      ...rule,
      count: 0,
      keys: [] as [string, number][],
    }));
    for (const row of own) {
      const { expected, selected } = action(row);
      const group = cases.get(row.caseId) ?? {
        scheduled: 0,
        observed: 0,
        actions: new Map<string, number>(),
      };
      group.scheduled++;
      if (expected !== null) labeled++;
      if (selected !== null) {
        group.observed++;
        group.actions.set(selected, (group.actions.get(selected) ?? 0) + 1);
        if (expected !== null) {
          comparable++;
          if (expected === selected) matches++;
          const mistake = mistakes.find(
            (rule) => rule.expected === expected && rule.actual === selected,
          );
          if (mistake !== undefined) {
            mistake.count++;
            mistake.keys.push([row.caseId, row.repeat]);
          }
        }
      }
      cases.set(row.caseId, group);
    }
    return {
      target,
      labeled,
      comparable,
      matches,
      mistakes,
      repeats: Array.from(cases, ([caseId, group]) => ({
        caseId,
        scheduled: group.scheduled,
        observed: group.observed,
        stability:
          group.scheduled === 1 || group.observed < 2
            ? "unmeasured"
            : group.observed < group.scheduled
              ? "incomplete"
              : group.actions.size === 1
                ? "stable"
                : "varied",
        frequencies: Array.from(group.actions, ([action, count]) => ({ action, count })),
      })),
    };
  });
  return {
    id: actionId,
    grader: grader.id,
    baseline,
    targets: aggregates,
    comparisons,
  };
}

export type ActionAnalysis = ReturnType<typeof analyzeActions>;

export function latencySummary(rows: readonly Trial[]) {
  const requests = rows.flatMap((row) => (row.request === null ? [] : [row.request]));
  const populations = (["recorded", "live_measured"] as const).map((source) => {
    const samples = requests
      .flatMap((request) =>
        request.timing.source === source && request.timing.elapsedMs !== null
          ? [request.timing.elapsedMs]
          : [],
      )
      .sort((a, b) => a - b);
    const n = samples.length;
    return {
      source,
      n,
      medianMs:
        n === 0 ? null : (samples[Math.floor((n - 1) / 2)]! + samples[Math.floor(n / 2)]!) / 2,
      p95Ms: n === 0 ? null : samples[Math.ceil(0.95 * n) - 1]!,
    };
  });
  return {
    unit: "ms",
    population: "dispatched_requests_with_complete_response_body",
    quantile: "median_midpoint_p95_nearest_rank",
    unknown: requests.filter((request) => request.timing.elapsedMs === null).length,
    populations,
  };
}

export type LatencySummary = ReturnType<typeof latencySummary>;

export const inspectCommand = (file: string, id: string) => {
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  return `urim eval inspect --report ${quote(file)} --case ${quote(id)}`;
};

export function datasetComparison(
  actions: ActionAnalysis,
  costs: readonly {
    target: string;
    planned: number;
    estimatedCost: { totals: { currency: string; amount: string }[]; knownRequests: number };
  }[],
) {
  return actions.targets.map((action) => {
    const row = costs.find((cost) => cost.target === action.target)!;
    const { knownRequests, totals } = row.estimatedCost;
    const subtotal = totals.length === 1 ? totals[0]! : null;
    const estimate =
      subtotal !== null && knownRequests === row.planned
        ? (Number(subtotal.amount) / row.planned) * 1000
        : null;
    return {
      target: row.target,
      caseTrials: row.planned,
      pricedRequests: knownRequests,
      matches: action.matches,
      comparableLabels: action.comparable,
      labeled: action.labeled,
      labeledMatchRate: action.comparable === 0 ? null : action.matches / action.comparable,
      currency: subtotal?.currency ?? null,
      knownSubtotal: subtotal?.amount ?? null,
      estimatePer1000:
        estimate === null || !Number.isFinite(estimate)
          ? null
          : decimalV2(Number(estimate.toPrecision(12))),
    };
  });
}

export type DatasetComparison = ReturnType<typeof datasetComparison>;
