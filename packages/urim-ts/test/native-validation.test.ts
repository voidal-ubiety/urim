import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeReply } from "../src/index.ts";
import type { Definition } from "../src/index.ts";
import { JEV, OPENAI, triage, severity } from "./fixtures.ts";

const binary = { ...triage, questions: { page: triage.questions.page } } satisfies Definition;
const choice = { ...triage, questions: { team: triage.questions.team } } satisfies Definition;
const ordinal = { ...severity, questions: { sev: severity.questions.sev } } satisfies Definition;
const reply = (body: unknown) => ({
  status: 200,
  headers: { "x-request-id": "req_validation" },
  body,
  latencyMs: 1,
});
const run = (family: string, d: Definition, name: string, a: Record<string, unknown>) =>
  decodeReply(
    d,
    family === "systemone" ? JEV : OPENAI,
    reply({ answers: family === "systemone" ? { [name]: a } : [{ ...a, name }] }),
  );
for (const family of ["systemone", "decisions"]) {
  const kind = family === "systemone" ? "noul" : "predicate";
  const field = family === "systemone" ? "noul" : "probability";
  for (const p of [1.5, -0.1, NaN, Infinity, true])
    test(`${family} rejects invalid native probability ${String(p)}`, () => {
      const r = run(family, binary, "page", { type: kind, [field]: p });
      assert.ok(!r.ok);
      assert.equal(r.error.type, "nonconformant_response");
    });
  test(`${family} rejects wrong kind despite plausible values`, () => {
    const r = run(family, binary, "page", {
      type: "choice",
      [field]: 0.9,
      choice: "yes",
      confidence: 0.9,
    });
    assert.ok(!r.ok);
    assert.equal(r.error.type, "nonconformant_response");
  });
  for (const confidence of [7, true, null, undefined])
    test(`${family} rejects invalid native confidence ${String(confidence)}`, () => {
      const probabilities =
        family === "systemone"
          ? {
              billing: 0,
              platform: 0,
              identity: 0,
              data: 1,
            }
          : ["billing", "platform", "identity", "data"].map((value) => ({
              value,
              probability: value === "data" ? 1 : 0,
            }));
      const r = run(family, choice, "team", {
        type: "choice",
        choice: "data",
        confidence,
        probabilities,
      });
      assert.ok(!r.ok);
      assert.equal(r.error.type, "nonconformant_response");
    });
  test(`${family} rejects incomplete distributions`, () => {
    const r = run(family, choice, "team", {
      type: "choice",
      choice: "data",
      confidence: 0.9,
      probabilities: family === "systemone" ? { data: 1 } : [{ value: "data", probability: 1 }],
    });
    assert.ok(!r.ok);
    assert.equal(r.error.type, "nonconformant_response");
  });
  for (const score of [999, 0.2])
    test(`${family} rejects out of range or inconsistent expected score ${score}`, () => {
      const probabilities =
        family === "systemone"
          ? {
              "0": 0.1,
              "1": 0.1,
              "2": 0.8,
            }
          : ["low", "mid", "high"].map((label, value) => ({
              label,
              value,
              probability: value === 2 ? 0.8 : 0.1,
            }));
      const r = run(family, ordinal, "sev", {
        type: "score",
        score,
        confidence: 0.7,
        probabilities,
        legend: {
          "0": "l",
          "1": "m",
          "2": "h",
        },
      });
      assert.ok(!r.ok);
      assert.equal(r.error.type, "nonconformant_response");
    });
}
for (const name of [null, "unknown", "page"])
  test(`decisions rejects missing correlation or duplicate name ${String(name)}`, () => {
    const a = {
      type: "predicate",
      name,
      probability: 0.9,
    };
    const r = decodeReply(binary, OPENAI, reply({ answers: name === "page" ? [a, a] : [a] }));
    assert.ok(!r.ok);
    assert.equal(r.error.type, "nonconformant_response");
    assert.equal(r.error.requestId, "req_validation");
  });
test("malformed sibling cannot hide behind a refusal", () => {
  const r = decodeReply(
    severity,
    OPENAI,
    reply({
      answers: [
        { type: "refusal", name: "sev" },
        {
          type: "predicate",
          name: "page",
          probability: 1.5,
        },
      ],
    }),
  );
  assert.ok(!r.ok);
  assert.equal(r.error.type, "nonconformant_response");
});

import { readFileSync } from "node:fs";
import type { Request } from "../../contracts/poc-1/spec.ts";
import {
  validateNativeAnswers,
  PROBABILITY_TOLERANCE,
  EXPECTATION_TOLERANCE,
} from "../src/camps/validation.ts";
const corpus = JSON.parse(
  readFileSync(new URL("../../contracts/poc-1/cases.json", import.meta.url), "utf8"),
) as {
  cases: {
    id: string;
    request: Request;
    nativeReply?: { body: unknown; bodyText?: string };
    expected: { kind: string };
  }[];
};
const profile = JSON.parse(
  readFileSync(new URL("../../contracts/poc-1/contract.json", import.meta.url), "utf8"),
) as Record<string, unknown>;
test("validation tolerances match the accepted portable profile", () => {
  assert.equal(PROBABILITY_TOLERANCE, profile["probabilityTolerance"]);
  assert.equal(EXPECTATION_TOLERANCE, profile["expectationTolerance"]);
});
for (const v of corpus.cases.filter((v) => v.nativeReply && !v.nativeReply.bodyText))
  test("native contract witness: " + v.id, () => {
    const questions = Object.fromEntries(
      v.request.questions.map((q) => [
        q.id,
        {
          type: q.kind === "binary" ? "noul" : q.kind === "ordinal" ? "score" : "choice",
          prompt: q.instructions,
          options:
            q.kind === "binary"
              ? { yes: "yes", no: "no" }
              : Object.fromEntries(
                  (q.kind === "choice" ? q.options : q.levels).map((o) => [o.id, o.description]),
                ),
        },
      ]),
    );
    const def = { ...triage, questions } as Definition;
    // V1 numeric object keys reorder in JS. This V2 authoring case requires an explicitly ordered compiler.
    if (v.id === "integer_order") {
      const q = v.request.questions[0];
      assert.ok(q?.kind === "ordinal");
      assert.notDeepEqual(
        Object.keys(questions[q.id]!.options),
        q.levels.map((o) => o.id),
      );
      return;
    }
    const before = JSON.stringify(v.nativeReply?.body);
    const r = validateNativeAnswers(
      def,
      v.nativeReply?.body,
      v.request.family,
      v.id === "conditional_unavailable",
    );
    assert.equal(r.ok, v.expected.kind === "result", r.ok ? v.id : r.message);
    assert.equal(JSON.stringify(v.nativeReply?.body), before);
  });
test("own prototype-looking question IDs survive public normalization", () => {
  const def = { ...binary, questions: Object.fromEntries([["__proto__", triage.questions.page]]) };
  const body = JSON.parse('{"answers":{"__proto__":{"type":"noul","noul":1}}}') as unknown;
  const r = decodeReply(def, JEV, reply(body));
  assert.ok(r.ok);
  assert.ok(Object.hasOwn(r.answers, "__proto__"));
  assert.equal(r.answers["__proto__"]?.value, "yes");
  assert.equal(Object.getPrototypeOf(r.answers), Object.prototype);
});
test("inherited option names cannot satisfy native membership", () => {
  const r = run("systemone", choice, "team", {
    type: "choice",
    choice: "toString",
    confidence: 0.8,
    probabilities: {
      billing: 0,
      platform: 0,
      identity: 0,
      data: 1,
    },
  });
  assert.ok(!r.ok);
  assert.equal(r.error.type, "nonconformant_response");
});
test("ordinal ties use declared order even when native entries are reordered", () => {
  const r = run("decisions", ordinal, "sev", {
    type: "score",
    score: 0.5,
    confidence: 0,
    probabilities: [
      {
        label: "high",
        value: 2,
        probability: 0,
      },
      {
        label: "mid",
        value: 1.0,
        probability: 0.5,
      },
      {
        label: "low",
        value: 0,
        probability: 0.5,
      },
    ],
  });
  assert.ok(r.ok);
  assert.equal(r.answers["sev"]?.value, "low");
  assert.equal(r.answers["sev"]?.native.value, 0.5);
});
test("Boolean ordinal positions are not numeric zero", () => {
  const r = run("decisions", ordinal, "sev", {
    type: "score",
    score: 0.5,
    confidence: 0,
    probabilities: [
      {
        label: "low",
        value: false,
        probability: 0.5,
      },
      {
        label: "mid",
        value: 1,
        probability: 0.5,
      },
      {
        label: "high",
        value: 2,
        probability: 0,
      },
    ],
  });
  assert.ok(!r.ok);
  assert.equal(r.error.type, "nonconformant_response");
});
