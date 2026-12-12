import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readEnvelope } from "../src/envelope-read.ts";
import type {
  Answer,
  DecisionEnvelope,
  Projection,
  Request,
  DecisionResult,
} from "../../contracts/poc-1/spec.ts";

// Compile-only checks for the public data view; no future client API is invoked.
function dataTypeBoundaries(choice: Extract<Answer, { kind: "choice" }>, envelope: DecisionEnvelope) {
  // @ts-expect-error Boolean IDs cannot become string choice identities.
  const wrongChoice: Answer = { ...choice, nativeValue: false };
  // @ts-expect-error A rejected envelope cannot be a successful V2 result.
  const wrongResult: DecisionResult = {
    ok: true,
    envelope: { ...envelope, acceptance: { mode: "strict", status: "rejected" } },
    error: null,
    attempts: [],
  };
  return [wrongChoice, wrongResult];
}
void dataTypeBoundaries;

type ObjectData = Record<string, unknown>;
type Vector = {
  id: string;
  rationale: string;
  sources: string[];
  request: Request;
  condition?: string;
  policyRejectedIds?: string[];
  nativeReply?: { body: ObjectData; bodyText?: string };
  expected:
    | { kind: "request"; wire: { path: string; body: ObjectData } }
    | {
        kind: "result";
        projection: Projection;
        raw?: unknown;
      }
    | {
        kind: "error";
        type: string;
        reason: string;
      };
  witness?: {
    rule: string;
    path: string[];
    expected?: unknown;
  };
};
const read = (name: string): unknown => JSON.parse(readFileSync(new URL(name, import.meta.url), "utf8"));
const profile = read("../../contracts/poc-1/contract.json") as {
  profile: string;
  targetEnvelope: string;
  probabilityTolerance: number;
  expectationTolerance: number;
  binaryConfidenceDecimals: number;
  maxQuestions: number;
  maxChoiceOptions: number;
  sources: string[];
};
const corpus = read("../../contracts/poc-1/cases.json") as {
  profile: string;
  evidenceKind: string;
  cases: Vector[];
};
const object = (v: unknown): ObjectData => {
  assert.ok(v !== null && typeof v === "object" && !Array.isArray(v));
  return v as ObjectData;
};
const list = (v: unknown): unknown[] => {
  assert.ok(Array.isArray(v));
  return v;
};
const unit = (v: unknown): boolean => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;
const pointer = (root: unknown, path: string[]): unknown =>
  path.reduce<unknown>((v, k) => (Array.isArray(v) ? v[Number(k)] : object(v)[k]), root);
const distributionValues = (v: unknown): unknown[] =>
  Array.isArray(v) ? v.map((x) => object(x)["probability"]) : Object.values(object(v));

test("POC corpus is independently authored, scoped and covers both endpoint families", () => {
  assert.equal(profile.profile, "urim/poc-1");
  assert.equal(profile.targetEnvelope, "urim/2");
  assert.equal(corpus.profile, profile.profile);
  assert.equal(corpus.evidenceKind, "synthetic");
  assert.equal(new Set(corpus.cases.map((v) => v.id)).size, corpus.cases.length);
  for (const family of ["systemone", "decisions"]) {
    assert.ok(corpus.cases.some((v) => v.request.family === family && v.expected.kind === "request"));
    assert.ok(corpus.cases.some((v) => v.request.family === family && v.expected.kind === "result"));
    assert.ok(corpus.cases.some((v) => v.request.family === family && v.expected.kind === "error"));
  }
  for (const id of [
    "binary_tie",
    "ordinal_expectation",
    "partial_refusal",
    "strict_refusal",
    "all_refused",
    "policy_abstention",
    "typed_option",
    "integer_order",
    "conditional_unavailable",
    "raw_on",
    "raw_off",
  ]) {
    assert.ok(
      corpus.cases.some((v) => v.id === id),
      id,
    );
  }
  const rawPair = corpus.cases.filter((v) => ["raw_on", "raw_off"].includes(v.id));
  assert.deepEqual(
    rawPair.map((v) => (v.expected.kind === "result" ? v.expected.projection : null))[0],
    rawPair.map((v) => (v.expected.kind === "result" ? v.expected.projection : null))[1],
  );
});

for (const v of corpus.cases)
  test("POC reference data: " + v.id, () => {
    assert.ok(v.rationale.length > 20 && v.sources.length > 0);
    assert.ok(v.sources.every((s) => profile.sources.includes(s)));
    if (v.expected.kind === "error") {
      const w = v.witness;
      assert.ok(w);
      const actual = pointer(v, w.path);
      switch (w.rule) {
        case "unit_interval":
          assert.equal(unit(actual), false);
          break;
        case "kind":
          assert.notEqual(actual, w.expected);
          break;
        case "string_id":
          assert.notEqual(typeof actual, "string");
          break;
        case "missing_field":
          assert.equal(Object.hasOwn(object(actual), String(w.expected)), false);
          break;
        case "duplicate_names": {
          const names = list(actual).map((a) => object(a)["name"]);
          assert.notEqual(names.length, new Set(names).size);
          break;
        }
        case "unknown_id":
          assert.ok(!list(w.expected).includes(actual));
          break;
        case "distribution_keys":
          assert.notDeepEqual(Object.keys(object(actual)).sort(), list(w.expected).slice().sort());
          break;
        case "distribution_sum": {
          const ps = distributionValues(actual);
          assert.ok(ps.every(unit));
          assert.ok(Math.abs((ps as number[]).reduce((a, b) => a + b, 0) - 1) > profile.probabilityTolerance);
          break;
        }
        case "score_range":
          assert.ok(typeof actual === "number" && (actual < 0 || actual > Number(w.expected)));
          break;
        case "score_mean": {
          const a = object(actual),
            ps = object(a["probabilities"]);
          const mean = Object.keys(ps).reduce((s, key) => s + Number(key) * Number(ps[key]), 0);
          assert.ok(Math.abs(Number(a["score"]) - mean) > profile.expectationTolerance);
          break;
        }
        case "selected_mode": {
          const a = object(actual),
            ps = object(a["probabilities"]);
          assert.ok(Number(ps[String(a["choice"])]) < Math.max(...Object.values(ps).map(Number)));
          break;
        }
        case "unsupported":
          assert.ok(!["binary", "choice", "ordinal"].includes(String(actual)));
          break;
        case "criteria":
          assert.equal(v.request.family, "decisions");
          assert.notEqual(actual, null);
          break;
        case "safe_integer":
          assert.equal(Number.isSafeInteger(actual), false);
          break;
        case "json":
          assert.throws(() => JSON.parse(String(actual)));
          break;
        default:
          assert.fail("Unreviewed witness rule: " + w.rule);
      }
      assert.equal(v.expected.type, v.nativeReply ? "nonconformant_response" : "invalid_definition");
      return;
    }
    assert.ok(v.request.questions.length > 0 && v.request.questions.length <= profile.maxQuestions);
    assert.equal(new Set(v.request.questions.map((q) => q.id)).size, v.request.questions.length);
    for (const q of v.request.questions) {
      assert.ok(typeof q.id === "string" && q.id.length > 0);
      if (q.kind !== "binary") {
        const options = q.kind === "choice" ? q.options : q.levels;
        assert.ok(
          options.length >= 2 && options.length <= (q.kind === "choice" ? profile.maxChoiceOptions : 10),
        );
        assert.ok(options.every((o) => typeof o.id === "string" && o.id.length > 0));
        assert.equal(new Set(options.map((o) => o.id)).size, options.length);
      }
    }
    if (v.expected.kind === "request") {
      const body = v.expected.wire.body;
      assert.equal(body["model"], v.request.model);
      const state =
        v.request.family === "systemone"
          ? body["state"]
          : object(list(object(list(body["input"])[0])["content"])[0])["data"];
      assert.deepEqual(state, v.request.state);
      const questions =
        v.request.family === "systemone"
          ? Object.keys(object(body["questions"]))
          : list(body["questions"]).map((q) => object(q)["name"]);
      assert.deepEqual(
        questions,
        v.request.questions.map((q) => q.id),
      );
      for (const [i, q] of v.request.questions.entries()) {
        const native = object(
          v.request.family === "systemone" ? object(body["questions"])[q.id] : list(body["questions"])[i],
        );
        assert.equal(native["instructions"], q.instructions);
        assert.equal(
          native["type"],
          q.kind === "binary"
            ? v.request.family === "systemone"
              ? "noul"
              : "predicate"
            : q.kind === "ordinal"
              ? "score"
              : "choice",
        );
        if (q.kind === "binary" && q.criteria !== null)
          assert.deepEqual(native["criteria"], { true: q.criteria.yes, false: q.criteria.no });
        if (q.kind === "choice")
          assert.deepEqual(
            v.request.family === "systemone" ? native["criteria"] : native["choices"],
            v.request.family === "systemone"
              ? Object.fromEntries(q.options.map((o) => [o.id, o.description]))
              : q.options.map((o) => ({ value: o.id, description: o.description })),
          );
        if (q.kind === "ordinal")
          assert.deepEqual(
            v.request.family === "systemone" ? native["criteria"] : native["levels"],
            v.request.family === "systemone"
              ? q.levels.map((o) => o.description)
              : q.levels.map((o) => ({ label: o.id, description: o.description })),
          );
      }
      return;
    }
    const p = v.expected.projection;
    assert.equal(p.modelIdentity.requested, v.request.model);
    assert.equal(p.modelIdentity.resolved, null);
    assert.equal(p.modelIdentity.returned, v.nativeReply?.body["model"]);
    const usage = object(v.nativeReply?.body["usage"]);
    assert.deepEqual(p.usage, { inputTokens: usage["input_tokens"], outputTokens: usage["output_tokens"] });
    for (const n of Object.values(p.usage)) assert.ok(n === null || (Number.isSafeInteger(n) && n >= 0));
    assert.deepEqual(
      p.outcomes.map((o) => o.id),
      v.request.questions.map((q) => q.id),
    );
    const answered = p.outcomes.filter((o) => o.status === "answered").length;
    assert.equal(p.acceptance.mode, v.request.acceptance);
    assert.equal(
      p.acceptance.status,
      answered === p.outcomes.length
        ? "accepted"
        : answered > 0 && v.request.acceptance === "partial"
          ? "partial"
          : "rejected",
    );
    for (const [i, o] of p.outcomes.entries()) {
      const nativeAnswers = v.nativeReply?.body["answers"];
      if (v.request.family === "systemone") assert.ok(Object.hasOwn(object(nativeAnswers), o.id));
      const native = object(
        v.request.family === "systemone"
          ? object(nativeAnswers)[o.id]
          : list(nativeAnswers).find((a) => object(a)["name"] === o.id),
      );
      if (o.status === "refused") {
        assert.equal("answer" in o, false);
        assert.equal(native["type"], "refusal");
        continue;
      }
      const a = o.answer,
        q = v.request.questions[i];
      assert.ok(q);
      assert.equal(a.kind, q.kind);
      assert.equal(
        a.nativeValue,
        native[
          q.kind === "binary"
            ? v.request.family === "systemone"
              ? "noul"
              : "probability"
            : q.kind === "ordinal"
              ? "score"
              : "choice"
        ],
      );
      assert.equal(a.confidence.nativeValue, q.kind === "binary" ? null : native["confidence"]);
      if (o.status === "abstained") assert.ok(v.policyRejectedIds?.includes(o.id));
      if (a.confidence.value === null) {
        assert.ok(v.condition);
        assert.equal(a.confidence.source, null);
        assert.equal(a.confidence.formula, null);
      } else assert.ok(unit(a.confidence.value));
      if (a.confidence.source === "native") {
        assert.equal(a.confidence.value, a.confidence.nativeValue);
        assert.equal(a.confidence.formula, "provider_unspecified");
      }
      if (q.kind === "binary") {
        assert.ok(unit(a.nativeValue));
        assert.equal(a.selectedOptionId, Number(a.nativeValue) >= 0.5 ? "yes" : "no");
        const factor = 10 ** profile.binaryConfidenceDecimals;
        assert.equal(
          a.confidence.value,
          Math.round(Math.abs(2 * Number(a.nativeValue) - 1) * factor) / factor,
        );
        assert.equal(a.confidence.source, "urim_derived");
        assert.equal(a.confidence.nativeValue, null);
        assert.equal(a.confidence.formula, "binary_margin_v1");
        assert.equal(a.distribution, null);
      } else if (a.distribution !== null) {
        const ids = (q.kind === "choice" ? q.options : q.levels).map((x) => x.id);
        assert.deepEqual(
          a.distribution.map((x) => x.optionId),
          ids,
        );
        for (const [j, item] of a.distribution.entries()) {
          const probabilities = native["probabilities"];
          const supplied: unknown =
            v.request.family === "systemone"
              ? object(probabilities)[q.kind === "ordinal" ? String(j) : item.optionId]
              : object(
                  list(probabilities).find(
                    (x) => object(x)[q.kind === "ordinal" ? "label" : "value"] === item.optionId,
                  ),
                )["probability"];
          assert.equal(item.probability, supplied);
          if (v.request.family === "decisions" && q.kind === "ordinal")
            assert.equal(
              object(list(probabilities).find((x) => object(x)["label"] === item.optionId))["value"],
              j,
            );
        }
        assert.ok(a.distribution.every((x) => unit(x.probability)));
        assert.ok(
          Math.abs(a.distribution.reduce((s, x) => s + x.probability, 0) - 1) <= profile.probabilityTolerance,
        );
        if (q.kind === "ordinal") {
          const mean = a.distribution.reduce((s, x, j) => s + j * x.probability, 0);
          assert.ok(Math.abs(Number(a.nativeValue) - mean) <= profile.expectationTolerance);
          const max = Math.max(...a.distribution.map((x) => x.probability));
          assert.equal(a.selectedOptionId, a.distribution.find((x) => x.probability === max)?.optionId);
        } else {
          assert.ok(ids.includes(String(a.selectedOptionId)));
          if (v.request.family === "systemone")
            assert.equal(
              a.distribution.find((x) => x.optionId === a.selectedOptionId)?.probability,
              Math.max(...a.distribution.map((x) => x.probability)),
            );
        }
      } else {
        assert.ok(v.condition);
        assert.equal(a.selectedOptionId, null);
      }
    }
    if (v.request.captureRaw) assert.deepEqual(v.expected.raw, v.nativeReply?.body);
    else assert.equal("raw" in v.expected, false);
  });

test("existing urim/1 reader retains label semantics, ignores additions and rejects urim/2", () => {
  const legacy = object(read("./golden/envelope.v1.example.json"));
  const current = readEnvelope({ ...legacy, extraFutureField: true });
  assert.equal(current.ok, true);
  if (current.ok) assert.deepEqual(current.envelope.answers, legacy["answers"]);
  const next = readEnvelope({ ...legacy, envelope: "urim/2" });
  assert.equal(next.ok, false);
  if (!next.ok) assert.ok(next.issues.some((i) => i.path === "envelope"));
});
