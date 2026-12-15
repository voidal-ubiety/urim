import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publish } from "../src/cli-files.ts";
import { main, type CliIo } from "../src/cli.ts";
import { caseRows } from "../src/eval-cli.ts";
import { Choice, Noul, Score } from "../src/question.ts";
import { QuestionKind } from "../src/vocabulary.ts";

const memIo = (files: Record<string, string> = {}) => {
  const out: string[] = [];
  const err: string[] = [];

  const io: CliIo = {
    readText: async (p) => {
      const v = files[p];
      if (v === undefined) throw new Error(`ENOENT ${p}`);
      return v;
    },
    async publish(outputs) {
      for (const [path, chunks] of outputs) files[path] = Array.from(chunks).join("");
    },
    out: (l) => out.push(l),
    err: (l) => err.push(l),
  };

  return {
    io,
    files,
    out,
    err,
  };
};

const fx = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

test("providers command regenerates constants from a registry", async () => {
  const m = memIo({ "r.json": fx("registry.example.json") });
  assert.equal(await main(["providers", "--registry", "r.json", "--out", "p.ts"], m.io), 0);
  assert.match(m.files["p.ts"]!, /Jev_1_14_0/);
});

test("unknown command prints usage and exits 1", async () =>
  assert.equal(await main(["nope"], memIo().io), 1));

test("bin: --help and -h print usage to stdout and exit 0 (matches urim-py)", () => {
  const bin = new URL("../bin/urim.ts", import.meta.url).pathname;
  for (const flag of ["--help", "-h"]) {
    const r = spawnSync(process.execPath, [bin, flag], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^usage:\n {2}urim providers /);
    assert.equal(r.stderr, "");
  }
});

test("help lists provider generation and comparison and retired commands do not load inputs", async () => {
  const help = memIo();
  assert.equal(await main(["--help"], help.io), 0);
  assert.ok(help.out.some(line => line.includes("urim man")));
  assert.match(help.out[1]!, /^  urim providers /);
  assert.match(help.out[2]!, /^  urim eval compare /);
  assert.match(help.out[3]!, /^  urim eval inspect /);
  for (const argv of [
    ["emit", "unreadable.ts", "--out", "retired"],
    [
      "fit",
      "unreadable.ts",
      "--cases",
      "unreadable.jsonl",
      "--fake",
      "unreadable.json",
      "--lock",
      "retired.json",
    ],
  ]) {
    const m = memIo();
    m.io.readText = async () => {
      assert.fail("retired command read a file");
    };
    assert.equal(await main(argv, m.io), 1);
    assert.deepEqual(m.out, []);
    assert.deepEqual(m.err, help.out);
    assert.deepEqual(m.files, {});
  }
});

test("compare rejects ambiguous transport selection before reading a case or decision", async () => {
  const memory = memIo();
  memory.io.readText = async () => { assert.fail("invalid comparison read files"); };
  const code = await main([
    "eval", "compare", "--decision", "decision.mts", "--cases", "cases.jsonl",
    "--out", "report.jsonl", "--live", "--recordings", "native.jsonl",
  ], memory.io);
  assert.equal(code, 1);
  assert.match(memory.err[0]!, /at most one transport mode/);
  assert.deepEqual(memory.files, {});
});

test("comparison help and the offline manual work without decision inputs", async () => {
  for (const args of [["eval", "compare", "-h"], ["help", "eval", "compare"], ["man"]]) {
    const m = memIo();
    assert.equal(await main(args, m.io), 0);
    assert.match(m.out.join("\n"), /SVG charts beside the Markdown file/);
    assert.deepEqual(m.files, {});
  }
  assert.equal(await main(["help", "eval", "typo"], memIo().io), 1);
});

test("compare reserves generated chart names before loading the decision", async () => {
  for (const [cases, out] of [
    ["cases.jsonl", "./report.md.dataset-1.svg"],
    ["report.md.scatter-2.svg", "result.jsonl"],
  ] as const) {
    const memory = memIo({ [out]: "previous" });
    const code = await main([
      "eval", "compare", "--decision", "missing.mts", "--cases", cases,
      "--out", out, "--markdown", "report.md",
    ], memory.io);

    assert.equal(code, 1);
    assert.match(memory.err[0]!, /output must differ/);
    assert.equal(memory.files[out], "previous");
  }
});

test("provider generation never replaces the registry", async () => {
  const original = fx("registry.example.json");
  const memory = memIo({ "registry.json": original });
  const code = await main([
    "providers", "--registry", "registry.json", "--out", "./registry.json",
  ], memory.io);

  assert.equal(code, 1);
  assert.match(memory.err[0]!, /output must differ/);
  assert.deepEqual(memory.files, { "registry.json": original });
  assert.deepEqual(memory.out, []);
});

test("a late replacement failure restores old reports and removes new charts", async (t) => {
  const folder = mkdtempSync(join(tmpdir(), "urim-report-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));

  const report = join(folder, "report.md");
  const chart = join(folder, "chart.svg");
  const data = join(folder, "trials.jsonl");
  writeFileSync(report, "original");

  function* rows() {
    yield "trial";
    // The final destination becomes a directory after validation and before rename.
    mkdirSync(data);
  }

  const outputs = new Map<string, Iterable<string>>([
    [report, ["replacement"]],
    [chart, ["chart"]],
    [data, rows()],
  ]);
  await assert.rejects(publish(outputs), { code: "EISDIR" });
  assert.equal(readFileSync(report, "utf8"), "original");
  assert.deepEqual(readdirSync(folder).sort(), ["report.md", "trials.jsonl"]);
});

test("action scoring reads each trial once and aligns repeats by identity", async () => {
  const { analyzeActions, groupTrials } = await import("../src/eval-analysis.ts");
  const targets = Array.from({ length: 40 }, (_, index) => `model-${index}`);
  const baseline = targets[39]!;
  let targetReads = 0;
  let questionReads = 0;
  const rows = targets.flatMap(target => {
    const primary = target === baseline;
    return (primary ? [1, 2] : [2, 1]).map(repeat => ({
      caseId: "one",
      repeat,
      get target() {
        targetReads++;
        return target;
      },
      get questions() {
        questionReads++;
        const selected = repeat === 1 ? "yes" : primary ? "no" : null;
        return [{
          id: "flag",
          expected: "yes",
          selected,
        }];
      },
    }));
  });
  const grader = { id: "exact", mapping: { yes: "yes", no: "no" } };
  const result = analyzeActions(
    groupTrials(targets, rows), baseline, "flag", grader,
    [{
      name: "miss",
      expected: "yes",
      actual: "no",
    }],
  );

  assert.deepEqual(result.targets.map(item => item.target), targets);
  assert.deepEqual(result.targets.at(-1)!.mistakes[0]!.keys, [["one", 2]]);
  assert.deepEqual(result.comparisons[0]!.changes.map(item => item.disposition), [
    "noncomparable", "unchanged",
  ]);
  assert.deepEqual({ targetReads, questionReads }, { targetReads: rows.length, questionReads: rows.length });
});

test("inspect waits for one complete comparison before printing a case", async () => {
  const plan = {
    type: "plan",
    mode: "replay",
    planned: 1,
    evidence: { revision: "before" },
  };
  const trial = { type: "trial", caseId: "c01" };
  const summary = { type: "summary", planned: 1 };
  const run = [plan, trial, summary];
  const other = { ...plan, evidence: { revision: "after" } };
  const inspect = async (rows: object[], id = "c01") => {
    const text = rows.map((row) => JSON.stringify(row)).join("\r\n\n");
    const memory = memIo({ report: text });
    const code = await main(["eval", "inspect", "--report", "report", "--case", id], memory.io);
    return { code, memory };
  };

  const valid = await inspect(run);
  assert.equal(valid.code, 0);
  assert.equal(JSON.parse(valid.memory.out[0]!).evidence.revision, "before");
  assert.deepEqual(JSON.parse(valid.memory.out[1]!), trial);

  const absent = await inspect(run, "absent");
  assert.equal(absent.code, 1);
  assert.match(absent.memory.err[0]!, /case not present/);

  for (const rows of [
    [...run, other, trial, summary],
    [plan, other, trial, summary],
    [trial, plan, summary],
    [plan, trial],
    [plan, trial, trial, summary],
    [plan, trial, { ...summary, planned: 2 }],
    [plan, trial, { ...summary, planned: true }],
    [{ ...plan, planned: true }, trial, summary],
    [{ ...plan, evidence: null }, trial, summary],
    [...run, summary],
    [...run, trial],
  ]) {
    const { code, memory } = await inspect(rows);
    assert.equal(code, 1, JSON.stringify(rows));
    assert.deepEqual(memory.out, []);
    assert.match(memory.err[0]!, /one complete comparison/);
  }
});

test("only Noul accepts boolean expectations, even when other questions use yes/no IDs", () => {
  const options = [
    { id: "no", description: "Negative" },
    { id: "yes", description: "Positive" },
  ];
  const questions = [
    Noul({ id: "is_urgent", instructions: "Is service blocked?" }),
    Choice({
      id: "route",
      instructions: "Escalate?",
      options,
    }),
    Score({
      id: "impact",
      instructions: "Rate the impact.",
      levels: options,
    }),
  ];
  const row = (expected: unknown) => JSON.stringify({
    caseId: "c01",
    input: { is_urgent: false },
    expected,
  });

  for (const [value, label] of [[true, "yes"], [false, "no"], ["yes", "yes"], ["no", "no"]]) {
    const expected = {
      is_urgent: value,
      route: "no",
      impact: "yes",
    };
    const [parsed] = caseRows(row(expected), questions);
    assert.deepEqual(parsed!.input, { is_urgent: false });
    assert.deepEqual(parsed!.expected, { ...expected, is_urgent: label });
  }
  assert.equal(caseRows(row(undefined), questions)[0]!.expected, null);

  for (const invalid of [
    { route: false }, { impact: true }, { missing: false }, { is_urgent: 0 },
    { is_urgent: 1 }, { is_urgent: "false" }, { is_urgent: null }, { is_urgent: true, route: false },
  ]) {
    assert.throws(() => caseRows(row(invalid), questions), /authored question and option IDs/);
  }
});

test("case labels use the options of their own question without rescanning the definition", () => {
  let reads = 0;
  const ids = Array.from({ length: 40 }, (_, index) => `queue_${index}`);
  const questions = ids.map(id => ({
    get id() {
      reads++;
      return id;
    },
    kind: QuestionKind.Choice,
    instructions: "Choose a queue.",
    options: [
      { id, description: "Local" },
      { id: "other", description: "Escalate" },
    ],
  }));
  const expected = Object.fromEntries(ids.map(id => [id, id]));
  const text = Array.from({ length: 100 }, (_, index) => JSON.stringify({
    caseId: `case-${index}`,
    input: {},
    expected,
  })).join("\n");

  const cases = caseRows(text, questions);
  assert.equal(cases.length, 100);
  assert.deepEqual(cases[99]!.expected, expected);
  assert.equal(reads, questions.length);

  for (const invalid of [{ queue_0: "queue_1" }, { constructor: "other" }, { queue_0: 0 }]) {
    const row = JSON.stringify({
      caseId: "invalid",
      input: {},
      expected: invalid,
    });
    assert.throws(() => caseRows(row, questions), /authored question and option IDs/);
  }
});
