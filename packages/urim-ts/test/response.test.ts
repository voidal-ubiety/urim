import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { decodeReplyV2, buildResultV2, readDecisionEnvelope, readEnvelope } from "../src/index.ts";
import type { DecisionEnvelope, RequestV2, Definition } from "../src/index.ts";
import { triage, JEV, OPENAI } from "./fixtures.ts";
const corpus = JSON.parse(
  readFileSync(new URL("../../contracts/poc-1/cases.json", import.meta.url), "utf8"),
) as { cases: any[] };
const reply = (body: unknown) => ({
  status: 200,
  headers: { "x-request-id": "req_v2" },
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
  test("V2 portable case: " + v.id, () => {
    if (v.nativeReply?.bodyText) {
      assert.throws(() => JSON.parse(v.nativeReply.bodyText));
      return;
    }
    const tier = v.request.family === "systemone" ? JEV : OPENAI;
    const before = JSON.stringify(v.nativeReply?.body);
    const decoded = decodeReplyV2(v.request as RequestV2, tier, reply(v.nativeReply?.body ?? {}), {
      unavailableSentinel: v.id === "conditional_unavailable",
      policyRejectedIds: v.policyRejectedIds ?? [],
    });
    if (v.expected.kind === "error") {
      assert.equal(decoded.ok, false);
      if (!decoded.ok) assert.equal(decoded.error.type, v.expected.type);
      assert.equal(buildResultV2({ ...parts(tier), decoded }).envelope, null);
      return;
    }
    assert.deepEqual(decoded.projection, v.expected.projection);
    assert.equal(decoded.ok, v.expected.projection.acceptance.status !== "rejected");
    if (!decoded.ok) assert.equal(decoded.error.type, "acceptance_failed");
    const result = buildResultV2({ ...parts(tier), decoded });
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
    if (v.request.captureRaw) assert.deepEqual(result.envelope.raw, v.nativeReply.body);
    else assert.equal(Object.hasOwn(result.envelope, "raw"), false);
    assert.equal(JSON.stringify(v.nativeReply?.body), before);
  });
const seed = corpus.cases.find((v) => v.id === "ordinal_expectation");
function envelope() {
  const decoded = decodeReplyV2(seed.request as RequestV2, JEV, reply(seed.nativeReply.body));
  const r = buildResultV2({ ...parts(JEV), decoded });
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
    readFileSync(new URL("./golden/envelope.v1.example.json", import.meta.url), "utf8"),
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
  test("V2 reader rejects contradictory or corrupt data: " + mutate.toString(), () => {
    const v = envelope();
    mutate(v);
    assert.equal(readDecisionEnvelope(v).ok, false);
  });
test("V2 reader accepts additive JSON fields and V1 remains readable", () => {
  assert.ok(readDecisionEnvelope({ ...envelope(), future: { enabled: true } }).ok);
  const old = JSON.parse(
    readFileSync(new URL("./golden/envelope.v1.example.json", import.meta.url), "utf8"),
  ) as unknown;
  assert.ok(readEnvelope(old).ok);
  assert.equal(readDecisionEnvelope(old).ok, false);
});
test("raw on/off cannot change acceptance and a later mutation cannot alter the captured response", () => {
  const body = structuredClone(seed.nativeReply.body);
  const on = decodeReplyV2({ ...seed.request, captureRaw: true } as RequestV2, JEV, reply(body));
  const off = decodeReplyV2({ ...seed.request, captureRaw: false } as RequestV2, JEV, reply(body));
  assert.deepEqual(on.projection, off.projection);
  assert.equal(on.ok, off.ok);
  const saved = JSON.stringify(on.raw);
  body.extra = "later";
  assert.equal(JSON.stringify(on.raw), saved);
});
test("invalid JSON data rejects equally with and without raw capture", () => {
  const body: any = structuredClone(seed.nativeReply.body);
  body.self = body;
  for (const captureRaw of [true, false]) {
    const r = decodeReplyV2({ ...seed.request, captureRaw } as RequestV2, JEV, reply(body));
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.error.type, "nonconformant_response");
  }
});
test("builder cannot turn a contradictory decoded acceptance into success", () => {
  const d = decodeReplyV2(seed.request as RequestV2, JEV, reply(seed.nativeReply.body));
  assert.ok(d.projection);
  const forged = {
    ...d,
    projection: { ...d.projection, acceptance: { mode: "strict", status: "rejected" } },
  } as any;
  const r = buildResultV2({ ...parts(JEV), decoded: forged });
  assert.equal(r.ok, false);
});

test("all policy-abstained responses reject in either acceptance mode", () => {
  for (const acceptance of ["strict", "partial"] as const) {
    const request = { ...seed.request, acceptance } as RequestV2;
    const d = decodeReplyV2(request, JEV, reply(seed.nativeReply.body), {
      policyRejectedIds: request.questions.map((q) => q.id),
    });
    assert.equal(d.ok, false);
    assert.equal(d.projection?.acceptance.status, "rejected");
    assert.ok(d.projection?.outcomes.every((o) => o.status === "abstained"));
  }
});
test("HTTP classification and retry units survive the V2 boundary", () => {
  const d = decodeReplyV2({ ...seed.request, family: "decisions" } as RequestV2, OPENAI, {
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
  const body = structuredClone(seed.nativeReply.body);
  delete body.model;
  Object.defineProperty(Object.prototype, "model", { value: "inherited", configurable: true });
  try {
    const d = decodeReplyV2(seed.request as RequestV2, JEV, reply(body));
    assert.ok(!d.ok);
    assert.equal(d.error.type, "nonconformant_response");
  } finally {
    delete (Object.prototype as any).model;
  }
});
test("builder selects projection members without letting extra fields replace frame ownership", () => {
  const d = decodeReplyV2(seed.request as RequestV2, JEV, reply(seed.nativeReply.body));
  assert.ok(d.projection);
  const withExtra = {
    ...d,
    projection: {
      ...d.projection,
      contract: { id: "forged", hash: "bad" },
      tier: {},
    },
  } as any;
  const r = buildResultV2({ ...parts(JEV), decoded: withExtra });
  assert.ok(r.envelope);
  assert.equal(r.envelope.contract.id, triage.contract);
  assert.equal(r.envelope.tier.id, JEV.id);
});
test("V2 rejects malformed metadata, invalid policy IDs and bounded-depth JSON in both raw modes", () => {
  for (const captureRaw of [false, true]) {
    const request = { ...seed.request, captureRaw } as RequestV2;
    for (const n of [-1, 1.5, true]) {
      const body = structuredClone(seed.nativeReply.body);
      body.usage.input_tokens = n;
      const d = decodeReplyV2(request, JEV, reply(body));
      assert.ok(!d.ok);
      assert.equal(d.error.type, "nonconformant_response");
    }
    const body = structuredClone(seed.nativeReply.body);
    let deep: any = {};
    for (let i = 0; i < 70; i++) deep = { child: deep };
    body.extra = deep;
    const d = decodeReplyV2(request, JEV, reply(body));
    assert.ok(!d.ok);
    const badPolicy = decodeReplyV2(request, JEV, reply(seed.nativeReply.body), {
      policyRejectedIds: ["unknown"],
    });
    assert.ok(!badPolicy.ok);
    assert.equal(badPolicy.error.type, "invalid_definition");
  }
});

test("metadata builder rejects missing fallback history rather than inventing an outage", () => {
  const d = decodeReplyV2(seed.request as RequestV2, JEV, reply(seed.nativeReply.body));
  const r = buildResultV2({
    ...parts(JEV),
    def: { ...triage, tiers: [OPENAI, JEV] },
    decoded: d,
  });
  assert.ok(!r.ok);
  assert.equal(r.error.type, "invalid_input");
});
test("V2 timestamp and threshold metadata have valid units and shapes", () => {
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

test("V2 construction snapshots caller-owned metadata instead of freezing inputs", () => {
  const owned = parts(JEV);
  const d = decodeReplyV2(seed.request as RequestV2, JEV, reply(seed.nativeReply.body));
  const r = buildResultV2({ ...owned, decoded: d });
  assert.ok(r.envelope);
  assert.equal(Object.isFrozen(owned.attempts[0]), false);
  assert.equal(Object.isFrozen(owned.cuts), false);
  assert.ok(Object.isFrozen(r.envelope.attempts[0]));
});

test("V2 enum members are strings, never coerced arrays", () => {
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
  const d = decodeReplyV2(
    { ...seed.request, acceptance: ["strict"] } as any,
    JEV,
    reply(seed.nativeReply.body),
  );
  assert.ok(!d.ok);
  assert.equal(d.error.type, "invalid_definition");
});
