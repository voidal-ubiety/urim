import { basename, dirname, join } from "node:path";

import { sha256 } from "./canonical.ts";
import type { CliIo } from "./cli.ts";
import {
  inspectCommand,
  type ActionAnalysis,
  type DatasetComparison,
  type LatencySummary,
} from "./eval-analysis.ts";
import type { Trial } from "./eval-cli.ts";

type Target = {
  target: string;
  provider: string;
  requestedModel: string;
  answered: number;
  planned: number;
};
type Totals = {
  totals: { currency: string; amount: string }[];
  knownRequests: number;
  unknownRequests: number;
};
type Summary = {
  planned: number;
  answered: number;
  error: number;
  skipped: number;
  missingRecording: number;
  missingCredentials: number;
  targets: Target[];
  estimatedCost: Totals;
  action: ActionAnalysis;
  dataset: DatasetComparison;
  latency: LatencySummary;
  pairs: {
    left: string;
    right: string;
    comparablePairs: number;
    disagreements: number;
    scheduledPairs: number;
  }[];
};
type QuestionRow = Trial["questions"][number];
type Entry = { trial: Trial; question: QuestionRow };
type Marker = {
  model: string;
  glyph: string;
  shape: number;
  color: string;
};
type Point = {
  x: number;
  y: number;
  xLiteral: string;
  marker: Marker;
  label: string;
};

const glyphs = ["o", "<>", "[]", "+"] as const;

function text(value: string | number | boolean | null) {
  if (value === null) return "unknown";
  return String(value)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[&<>|\\`\[\]*_!#]/g, (char) => `&#${char.charCodeAt(0)};`);
}

function table(header: string[], rows: string[][]) {
  const row = (cells: string[]) => `| ${cells.join(" | ")} |`;
  return [
    row(header),
    row(header.map((title) => (title === "Marker" ? ":---:" : ":---"))),
    ...rows.map(row),
    "",
  ];
}

function markers(
  targets: readonly Target[],
  configured: readonly { provider: string | undefined; tierId: string }[],
) {
  return new Map(
    targets.map((target, index) => {
      const shape =
        configured
          .filter((entry) => entry.provider === target.provider)
          .findIndex((entry) => entry.tierId === target.target) % glyphs.length;
      const color = `#${sha256(target.provider).slice(7, 13)}`;
      return [
        target.target,
        {
          model: `M${index + 1}`,
          glyph: glyphs[shape]!,
          shape,
          color,
        },
      ];
    }),
  );
}

const xml = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (char) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&apos;",
      })[char]!,
  );

function scatter(points: readonly Point[], xAxis: string, axis: string, yMax: number) {
  const xMax = Math.max(...points.map((point) => point.x), 1e-12);
  const [left, top, width, height] = [108, 36, 480, 216] as const;
  const base = top + height;
  const ticks = Array.from({ length: 6 }, (_, i) => {
    const x = left + (width * i) / 5,
      y = base - (height * i) / 5;
    const money = Number(((xMax * i) / 5).toPrecision(6)).toString();
    return `<path d="M${x} ${base}v6 M${left} ${y}h-6"/><text x="${x}" y="${base + 23}" text-anchor="middle">${money}</text><text x="${left - 10}" y="${y + 4}" text-anchor="end">${Number(((yMax * i) / 5).toPrecision(6))}</text>`;
  });
  const observations = points.map(({ x, y, xLiteral, marker, label }) => {
    const cx = left + width * (x / xMax),
      cy = base - height * (y / yMax);
    const shape =
      marker.shape === 0
        ? '<circle r="5"/>'
        : marker.shape === 1
          ? '<path d="M0 -7 L7 0 L0 7 L-7 0Z"/>'
          : marker.shape === 2
            ? '<rect x="-5" y="-5" width="10" height="10"/>'
            : '<path d="M-6 0H6 M0 -6V6" fill="none"/>';
    return `<g transform="translate(${cx} ${cy})" data-x="${xLiteral}" data-y="${y}" data-model="${marker.model}" fill="${marker.color}" stroke="${marker.color}"><title>${xml(label)} (${xLiteral}, ${y})</title>${shape}</g>`;
  });
  const description = `${xAxis} versus ${axis}. ${points.length} observations. Overlapping points retain the same coordinates.`;
  return [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 680 320" role="img" aria-labelledby="title desc">',
    `<title id="title">Provider comparison scatter</title><desc id="desc">${xml(description)}</desc>`,
    '<rect width="680" height="320" fill="white"/><g fill="#293846" stroke="none" font-family="sans-serif" font-size="12">',
    `<path d="M${left} ${top}V${base}H${left + width}" fill="none" stroke="#536376"/>`,
    '<style>path[d*="v6"]{stroke:#536376}</style>',
    ...ticks,
    `<text x="${left + width / 2}" y="307" text-anchor="middle">${xml(xAxis)}</text>`,
    `<text x="18" y="144" transform="rotate(-90 18 144)" text-anchor="middle">${xml(axis)}</text></g>`,
    ...observations,
    "</svg>",
    "",
  ].join("\n");
}

function groupQuestions(rows: readonly Trial[]) {
  const groups = new Map<
    string,
    {
      caseId: string;
      question: QuestionRow;
      entries: Entry[];
    }
  >();
  for (const trial of rows) {
    for (const question of trial.questions) {
      const key = JSON.stringify([trial.caseId, question.id]);
      const group = groups.get(key) ?? {
        caseId: trial.caseId,
        question,
        entries: [],
      };
      group.entries.push({ trial, question });
      groups.set(key, group);
    }
  }
  return groups.values();
}

export async function writeMarkdown(
  io: CliIo,
  path: string,
  reportPath: string,
  mode: string,
  rows: readonly Trial[],
  summary: Summary,
  configured: readonly { provider: string | undefined; tierId: string }[],
) {
  const legend = markers(summary.targets, configured);
  const lines = [
    "# Provider comparison",
    "",
    `Mode: ${mode}. Answered ${summary.answered}/${summary.planned} trials.`,
    "",
    `Errors: ${summary.error}. Skipped: ${summary.skipped}. Missing recordings: ${summary.missingRecording}. Missing credentials: ${summary.missingCredentials}.`,
    "",
    ...table(
      ["Marker", "Model", "Provider", "Requested model", "Target", "Answered"],
      summary.targets.map((target) => {
        const marker = legend.get(target.target)!;
        return [
          text(marker.glyph),
          marker.model,
          text(target.provider),
          text(target.requestedModel),
          text(target.target),
          `${target.answered}/${target.planned}`,
        ];
      }),
    ),
    "The marker and model key identify the configured target. Returned models and resolved revisions are shown per trial. Categorical selections are listed in the tables.",
    "",
  ];
  const writeChart = async (
    id: string,
    points: Point[],
    xAxis: string,
    yAxis: string,
    yMax: number,
  ) => {
    const image = `${basename(path)}.${id}.svg`;
    await io.writeText(join(dirname(path), image), scatter(points, xAxis, yAxis, yMax));
    lines.push(`![${text(xAxis)} vs. ${text(yAxis)}](<${encodeURIComponent(image)}>)`, "");
  };

  lines.push(
    "## Dataset comparison",
    "",
    `Action question: ${text(summary.action.id)}. Grader: ${text(summary.action.grader)}. Baseline: ${text(summary.action.baseline)}.`,
    "",
  );
  const dataset = new Map<string, Point[]>();
  const costAxis = (currency: string) => `Estimated cost per 1,000 case trials (${currency})`;
  for (const point of summary.dataset) {
    if (
      point.estimatePer1000 === null ||
      point.currency === null ||
      point.labeledMatchRate === null
    )
      continue;
    const marker = legend.get(point.target)!;
    const values = dataset.get(point.currency) ?? [];
    values.push({
      x: Number(point.estimatePer1000),
      y: point.labeledMatchRate * 100,
      xLiteral: point.estimatePer1000,
      marker,
      label: `${marker.model} ${point.target}, ${point.matches}/${point.comparableLabels} matched`,
    });
    dataset.set(point.currency, values);
  }
  let datasetIndex = 0;
  for (const [currency, points] of dataset) {
    await writeChart(
      `dataset-${++datasetIndex}`,
      points,
      costAxis(currency),
      "Labeled action match rate (%)",
      100,
    );
  }
  lines.push(
    ...table(
      [
        "Marker",
        "Model",
        "Matches / comparable",
        "Match rate",
        "Labeled",
        "Price coverage",
        "Known subtotal",
        "Cost per 1,000",
      ],
      summary.dataset.map((row) => {
        const marker = legend.get(row.target)!;
        const price = (amount: string | null) =>
          text(amount === null ? null : `${amount} ${row.currency}`);
        return [
          text(marker.glyph),
          marker.model,
          `${row.matches}/${row.comparableLabels}`,
          row.labeledMatchRate === null
            ? "unavailable"
            : `${(100 * row.labeledMatchRate).toFixed(2)}%`,
          String(row.labeled),
          `${row.pricedRequests}/${row.caseTrials}`,
          price(row.knownSubtotal),
          price(row.estimatePer1000),
        ];
      }),
    ),
  );
  lines.push(
    "## Changes from baseline",
    "",
    ...table(
      ["Model", "Improved", "Regressed", "Stayed wrong", "Unchanged", "Noncomparable"],
      summary.action.comparisons.map((row) => [
        legend.get(row.target)!.model,
        ...Object.values(row.counts).map(String),
      ]),
    ),
    ...table(
      ["Model", "Case", "Repeat", "Expected", "Baseline", "Observed", "Grade"],
      summary.action.comparisons.flatMap((row) =>
        row.changes.map((change) => [
          legend.get(row.target)!.model,
          text(change.caseId),
          String(change.repeat),
          text(change.expected),
          text(change.before),
          text(change.after),
          text(change.disposition),
        ]),
      ),
    ),
  );
  lines.push(
    "## Repeats and named mistakes",
    "",
    ...table(
      ["Model", "Case", "Observed / planned", "Stability", "Action frequencies"],
      summary.action.targets.flatMap((row) =>
        row.repeats.map((repeat) => [
          legend.get(row.target)!.model,
          text(repeat.caseId),
          `${repeat.observed}/${repeat.scheduled}`,
          text(repeat.stability),
          repeat.frequencies.map((entry) => `${text(entry.action)}: ${entry.count}`).join(", ") ||
            "unavailable",
        ]),
      ),
    ),
    ...table(
      ["Model", "Mistake", "Count"],
      summary.action.targets.flatMap((row) =>
        row.mistakes.map((mistake) => [
          legend.get(row.target)!.model,
          text(mistake.name),
          String(mistake.count),
        ]),
      ),
    ),
  );
  let chart = 0;
  for (const { caseId, question, entries } of groupQuestions(rows)) {
    lines.push(
      `## ${text(caseId)} / ${text(question.id)}`,
      "",
      text(question.text),
      "",
      `Expected: ${question.expected === null ? "unlabeled" : text(question.expected)}.`,
      "",
      "```sh",
      inspectCommand(reportPath, caseId).replace(/[\r\n]/g, ""),
      "```",
      "",
    );
    const byCurrency = new Map<string, Point[]>();
    const axis =
      question.kind === "binary"
        ? "Native probability of yes (0 to 1)"
        : "Native ordinal score (level index)";
    const yMax = question.kind === "binary" ? 1 : question.labels.length - 1;
    for (const { trial, question: answer } of entries) {
      const cost = trial.request?.cost,
        y = answer.nativeValue;
      if (
        question.kind === "choice" ||
        yMax <= 0 ||
        typeof y !== "number" ||
        y < 0 ||
        y > yMax ||
        cost == null ||
        cost.amount === null ||
        cost.currency === null ||
        !Number.isFinite(Number(cost.amount))
      )
        continue;
      const marker = legend.get(trial.target)!;
      const points = byCurrency.get(cost.currency) ?? [];
      points.push({
        x: Number(cost.amount),
        y,
        xLiteral: cost.amount,
        marker,
        label: `${marker.model} ${trial.model.returned ?? trial.model.requested} repeat ${trial.repeat}`,
      });
      byCurrency.set(cost.currency, points);
    }
    for (const [currency, points] of byCurrency) {
      await writeChart(
        `scatter-${++chart}`,
        points,
        `Estimated request cost (${currency})`,
        axis,
        yMax,
      );
    }
    lines.push(
      ...table(
        [
          "Marker",
          "Model",
          "Repeat",
          "Returned model",
          "Revision",
          "Trial / question",
          "Checked",
          "Native",
          "Confidence",
          "Match",
        ],
        entries.map(({ trial, question: item }) => {
          const marker = legend.get(trial.target)!;
          const confidence =
            item.confidence?.value == null
              ? "unknown"
              : `${item.confidence.value} (${item.confidence.source ?? "unknown source"})`;
          return [
            text(marker.glyph),
            marker.model,
            String(trial.repeat),
            text(trial.model.returned),
            text(trial.model.resolved),
            text(`${trial.status} / ${item.status}${trial.error ? ` / ${trial.error.code}` : ""}`),
            text(item.selected),
            text(item.nativeValue),
            text(confidence),
            item.match === null ? "unavailable" : item.match ? "yes" : "no",
          ];
        }),
      ),
    );
  }
  const requestRows = rows.flatMap((row) => {
    if (row.request === null) return [];
    const marker = legend.get(row.target)!,
      { usage, cost, timing } = row.request;
    return [
      [
        text(marker.glyph),
        marker.model,
        text(row.caseId),
        String(row.repeat),
        text(usage.inputTokens),
        text(cost.perMInputTokens),
        text(usage.outputTokens),
        text(cost.perMOutputTokens),
        text(cost.amount === null ? cost.reason : `${cost.amount} ${cost.currency}`),
        text(cost.priceTable === null ? null : `${cost.priceTable.id} (${cost.priceTable.asOf})`),
        text(cost.priceSource),
        text(timing.elapsedMs),
        text(timing.source),
      ],
    ];
  });
  lines.push(
    "## Request usage and price",
    "",
    "Usage and estimated price are listed once per request. Actual billing is unknown.",
    "",
    ...table(
      [
        "Marker",
        "Model",
        "Case",
        "Repeat",
        "Input tokens",
        "Input rate / 1M",
        "Output tokens",
        "Output rate / 1M",
        "Estimated cost",
        "Rate table",
        "Source",
        "Full body ms",
        "Timing source",
      ],
      requestRows,
    ),
    `Known subtotal: ${summary.estimatedCost.totals.map((total) => text(`${total.amount} ${total.currency}`)).join(", ") || "unavailable"}. ${summary.estimatedCost.knownRequests} priced, ${summary.estimatedCost.unknownRequests} unknown.`,
    "",
    "## Response time",
    "",
    "Completed response bodies only. Median uses the midpoint of the middle values and p95 uses nearest rank.",
    "",
    ...table(
      ["Timing source", "n", "Median ms", "p95 ms"],
      summary.latency.populations.map((population) => [
        text(population.source),
        String(population.n),
        text(population.medianMs),
        text(population.p95Ms),
      ]),
    ),
    `Requests with unavailable completed-body timing: ${summary.latency.unknown}.`,
    "",
    "## Pairwise disagreement",
    "",
    ...table(
      ["Left", "Right", "Disagreements", "Comparable", "Scheduled"],
      summary.pairs.map((pair) => [
        legend.get(pair.left)!.model,
        legend.get(pair.right)!.model,
        String(pair.disagreements),
        String(pair.comparablePairs),
        String(pair.scheduledPairs),
      ]),
    ),
  );
  await io.writeText(path, lines.join("\n") + "\n");
}
