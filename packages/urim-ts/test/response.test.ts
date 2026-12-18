import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { decodeDecisionReply, buildDecisionResult, readDecisionEnvelope, readEnvelope } from "../src/index.ts";
import type { DecisionEnvelope, Definition } from "../src/index.ts";
import { triage, JEV, OPENAI } from "./fixtures.ts";
import { contractCase, corpus } from "./contract-cases.ts";
const reply = (body: unknown) => ({
  status: 200,
  headers: { "x-request-id": "decision_request" },
  body,
  latencyMs: 1,
});
const parts = (tier: typeof JEV) => ({
  def: { ...triage, tiers: [tier] } as Definition,
  tier,
  contractHash: `sha256:${"a".repeat(64)}`,
  cuts: {},
  attempts: [
    {
      tier: tier.id,
      outcome: "ok" as const,
      latencyMs: 1,
    },
  ],
  requestIds: {},
  at: "2026-11-15T00:00:00.000Z",
});
for (const v of corpus.cases.filter((v) => v.expected.kind !== "request"))
  test("Portable decision case: " + v.id, () => {
    const literal = v.nativeReply?.bodyText;
    if (literal) {
      assert.throws(() => JSON.parse(literal));
      return;
    }
    const tier = v.request.family === "systemone" ? JEV : OPENAI;
    const before = JSON.stringify(v.nativeReply?.body);
    const decoded = decodeDecisionReply(v.request, tier, reply(v.nativeReply?.body ?? {}), {
      unavailableSentinel: v.id === "conditional_unavailable",
      policyRejectedIds: v.policyRejectedIds ?? [],
    });
    if (v.expected.kind === "error") {
      assert.equal(decoded.ok, false);
      if (!decoded.ok) assert.equal(decoded.error.type, v.expected.type);
      assert.equal(buildDecisionResult({ ...parts(tier), decoded }).envelope, null);
      return;
    }
    assert.equal(v.expected.kind, "result");
    assert.deepEqual(decoded.projection, v.expected.projection);
    assert.equal(decoded.ok, v.expected.projection.acceptance.status !== "rejected");
    if (!decoded.ok) assert.equal(decoded.error.type, "acceptance_failed");
    const result = buildDecisionResult({ ...parts(tier), decoded });
    assert.equal(result.ok, decoded.ok);
    assert.ok(result.envelope);
    const { acceptance, outcomes, modelIdentity, usage } = result.envelope;
    assert.deepEqual(
      {
        acceptance,
        outcomes,
        modelIdentity,
        usage: { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens },
      },
      v.expected.projection,
    );
    assert.equal(result.envelope.envelope, "urim/2");
    assert.ok(readDecisionEnvelope(JSON.parse(JSON.stringify(result.envelope))).ok);
    assert.equal(readEnvelope(result.envelope).ok, false);
    if (v.request.captureRaw) assert.deepEqual(result.envelope.raw, v.nativeReply?.body);
    else assert.equal(Object.hasOwn(result.envelope, "raw"), false);
    assert.equal(JSON.stringify(v.nativeReply?.body), before);
  });
const seed = contractCase("ordinal_expectation");
assert.ok(seed.nativeReply);
const original = seed.nativeReply.body;
function envelope() {
  const decoded = decodeDecisionReply(seed.request, JEV, reply(original));
  const r = buildDecisionResult({ ...parts(JEV), decoded });
  assert.ok(r.envelope);
  return structuredClone(r.envelope);
}
test("canonical decision envelope reader and legacy readers preserve their formats", async () => {
  const { canonicalize } = await import("../src/index.ts");
  const frame = envelope();
  const parsed = readDecisionEnvelope(frame);
  assert.ok(parsed.ok);
  const current: DecisionEnvelope = parsed.envelope;
  assert.equal(readDecisionEnvelope.name, "readDecisionEnvelope");
  assert.equal(canonicalize(current), canonicalize(frame));
  assert.equal(readEnvelope(frame).ok, false);
  const legacy: unknown = JSON.parse(
    readFileSync(new URL("./golden/envelope.example.json", import.meta.url), "utf8"),
  );
  assert.ok(readEnvelope(legacy).ok);
  assert.equal(readDecisionEnvelope(legacy).ok, false);
  for (const invalid of [
    null,
    { ...frame, envelope: "urim/3" },
    { ...frame, acceptance: { mode: "strict", status: "partial" } },
  ]) {
    const rejected = readDecisionEnvelope(invalid);
    assert.equal(rejected.ok, false);
  }
});
for (const mutate of [
  (v: any) => {
    v.envelope = "urim/1";
  },
  (v: any) => {
    v.outcomes[0].answer.nativeValue = 999;
  },
  (v: any) => {
    v.outcomes[0].answer.selectedOptionId = "unknown";
  },
  (v: any) => {
    v.outcomes[0].answer.confidence.value = 0.12;
  },
  (v: any) => {
    v.outcomes[0].answer.distribution[0].probability = -1;
  },
  (v: any) => {
    v.outcomes.push(v.outcomes[0]);
  },
  (v: any) => {
    v.usage.inputTokens = true;
  },
  (v: any) => {
    v.usage.outputTokens = -1;
  },
  (v: any) => {
    v.acceptance = { mode: "strict", status: "partial" };
  },
  (v: any) => {
    v.outcomes[0] = {
      id: v.outcomes[0].id,
      status: "refused",
      reason: null,
    };
  },
])
  test("Decision envelope reader rejects contradictory or corrupt data: " + mutate.toString(), () => {
    const v = envelope();
    mutate(v);
    assert.equal(readDecisionEnvelope(v).ok, false);
  });
test("Decision envelope reader accepts additive JSON fields and V1 remains readable", () => {
  assert.ok(readDecisionEnvelope({ ...envelope(), future: { enabled: true } }).ok);
  const old = JSON.parse(
    readFileSync(new URL("./golden/envelope.example.json", import.meta.url), "utf8"),
  ) as unknown;
  assert.ok(readEnvelope(old).ok);
  assert.equal(readDecisionEnvelope(old).ok, false);
});
test("raw on/off cannot change acceptance and a later mutation cannot alter the captured response", () => {
  const body = structuredClone(original);
  const on = decodeDecisionReply({ ...seed.request, captureRaw: true }, JEV, reply(body));
  const off = decodeDecisionReply({ ...seed.request, captureRaw: false }, JEV, reply(body));
  assert.deepEqual(on.projection, off.projection);
  assert.equal(on.ok, off.ok);
  const saved = JSON.stringify(on.raw);
  body.extra = "later";
  assert.equal(JSON.stringify(on.raw), saved);
});
test("invalid JSON data rejects equally with and without raw capture", () => {
  const body = structuredClone(original);
  body.self = body;
  for (const captureRaw of [true, false]) {
    const r = decodeDecisionReply({ ...seed.request, captureRaw }, JEV, reply(body));
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.error.type, "nonconformant_response");
  }
});
test("builder cannot turn a contradictory decoded acceptance into success", () => {
  const d = decodeDecisionReply(seed.request, JEV, reply(original));
  assert.ok(d.projection);
  const forged = {
    ...d,
    projection: { ...d.projection, acceptance: { mode: "strict", status: "rejected" } },
  } as any;
  const r = buildDecisionResult({ ...parts(JEV), decoded: forged });
  assert.equal(r.ok, false);
});

test("all policy-abstained responses reject in either acceptance mode", () => {
  for (const acceptance of ["strict", "partial"] as const) {
    const request = { ...seed.request, acceptance };
    const d = decodeDecisionReply(request, JEV, reply(original), {
      policyRejectedIds: request.questions.map((q) => q.id),
    });
    assert.equal(d.ok, false);
    assert.equal(d.projection?.acceptance.status, "rejected");
    assert.ok(d.projection?.outcomes.every((o) => o.status === "abstained"));
  }
});
test("HTTP classification and retry units survive the ordered boundary", () => {
  const d = decodeDecisionReply({ ...seed.request, family: "decisions" }, OPENAI, {
    status: 429,
    headers: { "retry-after": "2", "x-request-id": "limit_req" },
    body: {},
    latencyMs: 1,
  });
  assert.ok(!d.ok);
  assert.equal(d.error.type, "rate_limited");
  assert.equal(d.error.retryAfterMs, 2000);
  assert.equal(d.error.requestId, "limit_req");
});
test("required native metadata cannot come from an inherited property", () => {
  const body = structuredClone(original);
  delete body.model;
  Object.defineProperty(Object.prototype, "model", { value: "inherited", configurable: true });
  try {
    const d = decodeDecisionReply(seed.request, JEV, reply(body));
    assert.ok(!d.ok);
    assert.equal(d.error.type, "nonconformant_response");
  } finally {
    delete (Object.prototype as any).model;
  }
});
test("builder selects projection members without letting extra fields replace frame ownership", () => {
  const d = decodeDecisionReply(seed.request, JEV, reply(original));
  assert.ok(d.projection);
  const withExtra = {
    ...d,
    projection: {
      ...d.projection,
      contract: { id: "forged", hash: "bad" },
      tier: {},
    },
  } as any;
  const r = buildDecisionResult({ ...parts(JEV), decoded: withExtra });
  assert.ok(r.envelope);
  assert.equal(r.envelope.contract.id, triage.contract);
  assert.equal(r.envelope.tier.id, JEV.id);
});
test("Decoder rejects malformed metadata, invalid policy IDs and bounded-depth JSON in both raw modes", () => {
  for (const captureRaw of [false, true]) {
    const request = { ...seed.request, captureRaw };
    for (const n of [-1, 1.5, true]) {
      const body = structuredClone(original);
      assert.ok(body.usage && typeof body.usage === "object");
      body.usage = { ...body.usage, input_tokens: n };
      const d = decodeDecisionReply(request, JEV, reply(body));
      assert.ok(!d.ok);
      assert.equal(d.error.type, "nonconformant_response");
    }
    const body = structuredClone(original);
    let deep: any = {};
    for (let i = 0; i < 70; i++) deep = { child: deep };
    body.extra = deep;
    const d = decodeDecisionReply(request, JEV, reply(body));
    assert.ok(!d.ok);
    const badPolicy = decodeDecisionReply(request, JEV, reply(original), {
      policyRejectedIds: ["unknown"],
    });
    assert.ok(!badPolicy.ok);
    assert.equal(badPolicy.error.type, "invalid_definition");
  }
});

test("metadata builder rejects missing fallback history rather than inventing an outage", () => {
  const d = decodeDecisionReply(seed.request, JEV, reply(original));
  const r = buildDecisionResult({
    ...parts(JEV),
    def: { ...triage, tiers: [OPENAI, JEV] },
    decoded: d,
  });
  assert.ok(!r.ok);
  assert.equal(r.error.type, "invalid_input");
});
test("Decision timestamp and threshold metadata have valid units and shapes", () => {
  for (const at of [
    "bad",
    "2026-02-30T00:00:00Z",
    "2026-11-15T25:00:00Z",
    "2026-11-15T00:00:00+24:00",
    "2026-11-15T00:00:00+02:99",
  ])
    assert.equal(readDecisionEnvelope({ ...envelope(), at }).ok, false);
  assert.ok(readDecisionEnvelope({ ...envelope(), at: "2024-02-29T12:30:59.123456+02:00" }).ok);
  assert.equal(
    readDecisionEnvelope({
      ...envelope(),
      thresholds: {
        broken: {
          value: 0.5,
          source: "default",
          passes: "yes",
          confidence: 0.7,
        },
      },
    }).ok,
    false,
  );
});

test("Envelope construction snapshots caller-owned metadata instead of freezing inputs", () => {
  const owned = parts(JEV);
  const d = decodeDecisionReply(seed.request, JEV, reply(original));
  const r = buildDecisionResult({ ...owned, decoded: d });
  assert.ok(r.envelope);
  assert.equal(Object.isFrozen(owned.attempts[0]), false);
  assert.equal(Object.isFrozen(owned.cuts), false);
  assert.ok(Object.isFrozen(r.envelope.attempts[0]));
});

test("Decision enum members are strings, never coerced arrays", () => {
  const changes = [
    (v: any) => {
      v.outcomes[0].answer.confidence.source = ["native"];
    },
    (v: any) => {
      v.outcomes[0].answer.kind = ["ordinal"];
    },
    (v: any) => {
      v.tier.camp = ["systemone"];
    },
    (v: any) => {
      v.tier.role = ["primary"];
    },
    (v: any) => {
      v.attempts[0].outcome = ["timeout"];
    },
    (v: any) => {
      v.usage.cost = {
        amount: 1,
        currency: "USD",
        source: ["estimated"],
      };
    },
  ];
  for (const change of changes) {
    const v = envelope();
    change(v);
    assert.equal(readDecisionEnvelope(v).ok, false);
  }
  const d = decodeDecisionReply(
    { ...seed.request, acceptance: ["strict"] } as any,
    JEV,
    reply(original),
  );
  assert.ok(!d.ok);
  assert.equal(d.error.type, "invalid_definition");
});

test("a partial acceptance cannot be relabeled as strict", () => {
  const partial = contractCase("partial_refusal");
  assert.ok(partial.nativeReply);
  const decoded = decodeDecisionReply(partial.request, OPENAI, reply(partial.nativeReply.body));
  const result = buildDecisionResult({ ...parts(OPENAI), decoded });
  assert.ok(result.ok);
  assert.equal(result.envelope.acceptance.status, "partial");

  const frame = {
    ...result.envelope,
    acceptance: { ...result.envelope.acceptance, mode: "strict" },
  };
  assert.equal(readDecisionEnvelope(frame).ok, false);
});

test("Guardian answers are bound to the requested selector across all three question kinds", () => {
  for (const id of ["binary_upper", "string_choice", "ordinal_expectation"]) {
    const { request, nativeReply } = contractCase(id);
    for (const model of [
      "guardian-1-decider",
      "guardian-decider-latest",
      "perplexity/guardian-1-decider",
      "perplexity/guardian-decider-latest",
    ]) {
      const target = {
        ...JEV,
        provider: "perplexity",
        model,
      };
      const decode = (returned: string) => decodeDecisionReply(
        { ...request, model }, target, reply({ ...nativeReply!.body, model: returned }),
      );
      assert.ok(decode(model).ok);
      const other = model === "guardian-1-decider" ? "guardian-decider-latest" : "guardian-1-decider";
      const mismatch = decode(other);
      assert.ok(!mismatch.ok);
      assert.equal(mismatch.error.type, "nonconformant_response");
    }
  }
});
