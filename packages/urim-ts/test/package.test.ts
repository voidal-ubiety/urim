// Release metadata: the npm name is `@voidal-ubiety/urim` and the public entry points resolve by that name (self-reference).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as Record<
  string,
  unknown
>;

test("package name is `@voidal-ubiety/urim`", () => {
  assert.equal(pkg.name, "@voidal-ubiety/urim");
});

test("`@voidal-ubiety/urim` and `@voidal-ubiety/urim/adapters` resolve by package name", async () => {
  const core = (await import("@voidal-ubiety/urim")) as Record<string, unknown>;
  const adapters = (await import("@voidal-ubiety/urim/adapters")) as Record<string, unknown>;
  assert.equal(typeof core.createClient, "function");
  assert.equal(typeof core.UrimClient, "function");
  assert.deepEqual(core.QuestionKind, {
    Binary: "binary",
    Choice: "choice",
    Ordinal: "ordinal",
  });
  const { QuestionKind } = await import("@voidal-ubiety/urim");
  assert.equal(QuestionKind.Noul, QuestionKind.Binary);
  assert.equal(QuestionKind.Score, QuestionKind.Ordinal);
  assert.deepEqual(Object.values(QuestionKind), ["binary", "choice", "ordinal"]);
  assert.equal((core.AcceptanceMode as Record<string, string>).Strict, "strict");
  const factories = Object.keys(adapters).filter((k) => k !== "httpAdapter");
  assert.ok(factories.length >= 2 && factories.includes("openaiDecisions"));
  for (const k of factories) assert.equal(typeof adapters[k], "function", k);
});

test("capability version symbols keep their public wire values", async () => {
  const { CapabilityProfileVersion, RequestAdapterRevision } = await import("@voidal-ubiety/urim");
  assert.equal(CapabilityProfileVersion.Poc1, "urim/poc-1");
  assert.equal(RequestAdapterRevision.Request1, "urim/request-1");
});

test("release metadata: 0.1.0-alpha.2, publishable, Apache-2.0, repository", () => {
  assert.equal(pkg.version, "0.1.0-alpha.2");
  assert.deepEqual(pkg.publishConfig, { access: "public", tag: "alpha" });
  const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"));
  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages[""].version, pkg.version);
  assert.equal(pkg.private, undefined);
  assert.equal(pkg.license, "Apache-2.0");
  assert.deepEqual(pkg.repository, {
    type: "git",
    url: "git+https://github.com/voidal-ubiety/urim.git",
    directory: "packages/urim-ts",
  });
});

test("published entry points are built JS + .d.ts under dist/; source only under the private `urim-dev-source` condition (a generic `source` condition would resolve to unshipped files for consumers)", () => {
  const exp = pkg.exports as Record<string, Record<string, string>>;
  for (const [sub, file] of [
    [".", "index"],
    ["./zod", "zod"],
    ["./testing", "testing"],
    ["./adapters", "adapters/index"],
  ] as const) {
    assert.deepEqual(exp[sub], {
      "urim-dev-source": `./src/${file}.ts`,
      types: `./dist/src/${file}.d.ts`,
      default: `./dist/src/${file}.js`,
    });
  }
  assert.deepEqual(pkg.bin, { urim: "dist/bin/urim.js" });
  assert.deepEqual(pkg.files, ["dist", "CLI.md", "man/urim.1", "LICENSE", "NOTICE"]);
});

test("the ordinary routing policy type declares its own public shape", () => {
  const source = readFileSync(new URL("../src/routing-policy.ts", import.meta.url), "utf8");
  assert.match(source, /export type RoutingPolicy\s*=\s*\{/);
});

test("LICENSE and NOTICE match the repository root", () => {
  for (const f of ["LICENSE", "NOTICE"]) {
    assert.equal(
      readFileSync(new URL(`../${f}`, import.meta.url), "utf8"),
      readFileSync(new URL(`../../../${f}`, import.meta.url), "utf8"),
    );
  }
});

test("registry links and keywords", () => {
  assert.deepEqual(pkg.bugs, { url: "https://github.com/voidal-ubiety/urim/issues" });
  assert.equal(pkg.homepage, "https://urim.sh");
  assert.ok((pkg.keywords as string[]).includes("llm"));
});

test("ordinary result and plan types are declared under their current names", async () => {
  const ts = await import("typescript");
  const source = readFileSync(new URL("../src/decision-types.ts", import.meta.url), "utf8");
  const declaration = ts.createSourceFile("decision-types.ts", source, ts.ScriptTarget.ESNext);
  for (const name of ["DecisionResult", "QuestionOutcome", "ExecutionPlan", "PlanStep", "FailureBranch"]) {
    const node = declaration.statements.find(
      (statement): statement is import("typescript").TypeAliasDeclaration =>
        ts.isTypeAliasDeclaration(statement) && statement.name.text === name,
    );
    assert.ok(node, name);
    assert.equal(ts.isTypeReferenceNode(node.type), false, name);
  }
});

test("ordinary result and plan names type the existing client", async () => {
  const module = await import("@voidal-ubiety/urim");
  const { OutcomeStatus, QuestionKind } = module;
  const check = (
    client: InstanceType<typeof module.UrimClient>,
    definition: import("@voidal-ubiety/urim").OrderedDefinition<{ text: string }>,
    legacyStep: import("@voidal-ubiety/urim").Plan["steps"][number],
  ) => {
    const plan: import("@voidal-ubiety/urim").ExecutionPlan = client.explain(definition, {
      text: "synthetic",
    });
    const result: Promise<import("@voidal-ubiety/urim").DecisionResult> = client.decide(definition, {
      text: "synthetic",
    });
    const legacyProvider: string = legacyStep.tier.provider;
    if (plan.ok) {
      const step: import("@voidal-ubiety/urim").PlanStep | undefined = plan.steps[0];
      const tierId: string | undefined = step?.tier;
      const timeoutMs: number | null | undefined = step?.timeoutMs;
      const branches: readonly import("@voidal-ubiety/urim").FailureBranch[] = step?.onFailure ?? [];
      const fallback: import("@voidal-ubiety/urim").PlanStep | undefined = branches[0]?.steps[0];
      void [tierId, timeoutMs, fallback];
    }
    return result.then((value) => {
      if (!value.ok) return value.error.type;
      const outcome: import("@voidal-ubiety/urim").QuestionOutcome | undefined = value.envelope.outcomes[0];
      if (outcome?.status === OutcomeStatus.Answered && outcome.answer.kind === QuestionKind.Ordinal) {
        const score: number = outcome.answer.nativeValue;
        return score;
      }
      return legacyProvider;
    });
  };
  assert.equal(typeof module.UrimClient, "function");
  void check;
});

test("execution lock operations and the decision envelope reader have one public name", async () => {
  const sdk = await import("@voidal-ubiety/urim");
  for (const name of [
    "createExecutionLock",
    "serializeExecutionLock",
    "parseExecutionLock",
    "validateExecutionLock",
    "readDecisionEnvelope",
  ]) {
    assert.equal(typeof Reflect.get(sdk, name), "function", name);
  }
});

test("both distributions ship the same offline helpfile and section-one manual", () => {
  assert.deepEqual(pkg.man, ["./man/urim.1"]);
  for (const [npmFile, pythonFile] of [
    ["CLI.md", "src/urim/CLI.md"],
    ["man/urim.1", "man/urim.1"],
  ]) {
    const actual = readFileSync(new URL(`../${npmFile}`, import.meta.url), "utf8");
    const expected = readFileSync(new URL(`../../urim-py/${pythonFile}`, import.meta.url), "utf8");
    assert.equal(actual, expected);
  }
});

test("the policy client and compiled request helpers have direct public names", async () => {
  const sdk = await import("@voidal-ubiety/urim");
  for (const name of [
    "createPolicyClient",
    "defineResolvedDecision",
    "compileRequest",
    "decodeDecisionReply",
    "buildDecisionResult",
    "emitExecution",
    "evaluateQuality",
  ] as const) {
    assert.equal(sdk[name].name, name);
  }
  assert.deepEqual(Object.keys(sdk).filter((name) => /v\d+/i.test(name)), []);
});
