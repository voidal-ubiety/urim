import { test } from "node:test";
import assert from "node:assert/strict";
import * as urim from "../src/index.ts";
import { JEV, OPENAI } from "./fixtures.ts";
function setup() {
  const def = urim.defineResolvedDecision({
    contract: "budget@1.0.0",
    tiers: [JEV, OPENAI],
    input: {
      parse: (value: unknown) => ({ ok: true as const, value }),
      toJSONSchema: () => ({ type: "object" }),
    },
    questions: [
      {
        id: "flag",
        kind: "binary",
        instructions: "Flag?",
        criteria: null,
      },
    ],
  });
  const policy: any = {
    targets: def.tiers.map((t) => {
      const endpoint = `https://example.invalid/v1/${t.camp}`;
      return {
        tierId: t.id,
        endpoint,
        capability: {
          id: "synthetic",
          revision: "1",
          profile: "urim/poc-1",
          adapterRevision: "urim/request-1",
          provider: t.provider,
          family: t.camp,
          model: t.provider === JEV.provider ? "jev-1.14.0" : t.model,
          endpoint,
          apiVersion: null,
          featureHeaders: {},
          support: "supported",
          questionKinds: ["binary"],
          maxQuestions: 10,
          maxChoiceOptions: 10,
          maxOrdinalLevels: 10,
          sources: ["https://example.invalid/synthetic"],
        },
        quality: [
          {
            questionId: "flag",
            metric: "binary_margin_v1",
            cutoff: 0.7,
          },
        ],
      };
    }),
    on: ["acceptance_failed", "timeout", "budget"],
    cost: {
      mode: "total_estimated_exposure",
      currency: "USD",
      maxCost: 0.1,
      prices: {
        id: "synthetic-prices",
        asOf: "2026-11-15",
        url: "https://example.invalid/prices",
        entries: Object.fromEntries(def.tiers.map((t) => [t.id, { perCall: 0.06, currency: "USD" }])),
      },
    },
  };
  const calls: any[] = [];
  const reply = (c: any, p: number) => ({
    status: 200,
    headers: {},
    latencyMs: 0,
    body: {
      model: c.request.model,
      usage: { input_tokens: 1, output_tokens: 0 },
      answers:
        c.request.family === "systemone"
          ? { flag: { type: "noul", noul: p } }
          : [
              {
                name: "flag",
                type: "predicate",
                probability: p,
              },
            ],
    },
  });
  const adapter: any = {
    provider: "*",
    sendCompiled: async (c: any) => {
      calls.push(c);
      return reply(c, calls.length === 1 ? 0.6 : 0.9);
    },
  };
  return {
    def,
    policy,
    calls,
    adapter,
    reply,
  };
}
test("explicit total estimate reserves 0.06 and does not dispatch another 0.06 under 0.10", async () => {
  const s = setup();
  const c = urim.createPolicyClient({ adapters: [s.adapter] });
  const r = await c.decide(s.def, {}, s.policy);
  assert.equal(s.calls.length, 1);
  assert.equal(r.error?.type, "budget");
  assert.deepEqual(
    r.attempts.map((a) => a.outcome),
    ["acceptance_failed", "skipped_budget"],
  );
  assert.equal((r.attempts[0] as any).cost.reservedAfter, "0.06");
  assert.equal((r.attempts[1] as any).cost.reservedAfter, "0.06");
});
test("a per-attempt allocation times out primary and leaves original total for fallback", async () => {
  const s = setup();
  delete s.policy.cost;
  s.policy.targets[0].timeoutMs = 5;
  s.adapter.sendCompiled = async (c: any) => {
    s.calls.push(c);
    return s.calls.length === 1 ? await new Promise(() => {}) : s.reply(c, 0.9);
  };
  const r = await urim
    .createPolicyClient({ adapters: [s.adapter], now: () => 0 })
    .decide(s.def, {}, s.policy, { deadlineMs: 100 });
  assert.ok(r.ok);
  assert.equal(s.calls.length, 2);
  assert.equal((r.attempts[0] as any).timing.timeoutScope, "attempt");
});
export { setup };
const client = (s: ReturnType<typeof setup>, extra: any = {}) =>
  urim.createPolicyClient({ adapters: [s.adapter], ...extra });
test("per-attempt mode permits both 0.06 calls and labels aggregate exposure honestly", async () => {
  const s = setup();
  s.policy.cost.mode = "per_attempt_estimate";
  const r = await client(s).decide(s.def, {}, s.policy);
  assert.ok(r.ok);
  assert.equal(s.calls.length, 2);
  assert.equal(r.attempts[1]?.cost?.reservedAfter, "0.12");
  assert.equal(r.attempts[1]?.cost?.billing, "unknown");
  assert.ok(urim.readDecisionEnvelope(r.envelope).ok);
});
test("exact decimal cap equality does not reject 0.1 plus 0.2 under 0.3", async () => {
  const s = setup();
  s.policy.cost.maxCost = 0.3;
  s.policy.cost.prices.entries[JEV.id].perCall = 0.1;
  s.policy.cost.prices.entries[OPENAI.id].perCall = 0.2;
  const r = await client(s).decide(s.def, {}, s.policy);
  assert.ok(r.ok);
  assert.equal(r.attempts[1]?.cost?.reservedAfter, "0.3");
});
test("known zero estimate is distinct from unknown under a zero limit", async () => {
  const s = setup();
  s.policy.cost.maxCost = 0;
  for (const e of Object.values(s.policy.cost.prices.entries) as any[]) e.perCall = 0;
  const r = await client(s).decide(s.def, {}, s.policy);
  assert.ok(r.ok);
  assert.equal(r.attempts[1]?.cost?.reservedAfter, "0");
  assert.equal(r.attempts[1]?.cost?.unknownAfter, 0);
});
for (const kind of ["missing_price", "currency_mismatch", "unknown_input_price"])
  test("unknown estimate dispatches under D5: " + kind, async () => {
    const s = setup();
    if (kind === "missing_price") delete s.policy.cost.prices.entries[JEV.id];
    else if (kind === "currency_mismatch") s.policy.cost.prices.entries[JEV.id].currency = "EUR";
    else {
      s.policy.cost.prices.entries[JEV.id] = {
        perMInputTokens: null,
        perMOutputTokens: 10,
        currency: "USD",
      };
    }
    const r = await client(s).decide(s.def, {}, s.policy);
    assert.ok(r.ok);
    assert.equal(s.calls.length, 2);
    assert.equal(r.attempts[0]?.cost?.estimate, null);
    assert.equal(r.attempts[0]?.cost?.reason, kind);
    assert.equal(r.attempts[1]?.cost?.unknownBefore, 1);
    assert.equal(r.attempts[1]?.cost?.reservedAfter, "0.06");
  });
test("explain and execution use the same hypothetical retained reservation calculations", async () => {
  const s = setup(),
    c = client(s);
  const plan = c.explain(s.def, {}, s.policy);
  assert.ok(plan.ok);
  assert.equal(s.calls.length, 0);
  assert.deepEqual(
    plan.steps.map((s) => s.action),
    ["call", "skip_budget"],
  );
  assert.equal(plan.assumption, "all_reached_attempts_fall_back");
  const r = await c.decide(s.def, {}, s.policy);
  assert.deepEqual(
    r.attempts.map((a) => a.cost),
    plan.steps.map((s) => s.cost),
  );
});
function contextualBudget(primaryCost: number, secondReason: "budget" | "timeout") {
  const s = setup();
  const third = urim.tier({
    provider: "fixture-budget",
    model: "mock",
    version: "1",
    camp: "systemone",
    questionTypes: ["noul"],
  });
  const definition = urim.defineResolvedDecision({ ...s.def, tiers: [...s.def.tiers, third] });
  const a = { ...s.policy.targets[0], quality: [] };
  const b = { ...s.policy.targets[1], quality: [] };
  const c: urim.RoutingTarget = {
    ...a,
    tierId: third.id,
    capability: {
      ...a.capability,
      provider: third.provider,
      model: third.model,
    },
  };
  s.policy.cost.prices.entries[JEV.id].perCall = primaryCost;
  s.policy.cost.prices.entries[third.id] = { perCall: 0.06, currency: "USD" };
  const routing = {
    targets: [a, b, c],
    cost: s.policy.cost,
    selection: {
      rules: [],
      otherwise: a.tierId,
      onFailure: [
        { reason: urim.FailureReason.ProviderUnavailable, tierId: b.tierId },
        { reason: secondReason, tierId: c.tierId },
      ],
    },
  } satisfies urim.RoutingPolicy;
  const sends: string[] = [];
  const adapter = (failure: "provider_unavailable" | "timeout") => ({
    provider: "*",
    async sendCompiled(compiled: urim.CompiledRequest) {
      const tierId = compiled.wire.tierId;
      sends.push(tierId);
      if (tierId !== JEV.id) return s.reply(compiled, 0.9);
      if (failure === "timeout") throw new urim.UrimError("timeout", "synthetic timeout");
      return { ...s.reply(compiled, 0.9), status: 529 };
    },
  });
  return {
    definition,
    routing,
    sends,
    adapter,
    third,
  };
}

test("contextual explain follows the budget edge and matches actual reservations", async () => {
  const { definition, routing, sends, adapter, third } = contextualBudget(0.2, "budget");
  const client = new urim.UrimClient({ routing, adapters: [adapter("provider_unavailable")] });
  const plan = client.explain(definition, {});
  assert.ok(plan.ok);
  assert.equal(plan.assumption, "conditional_on_attempt_failure");
  assert.deepEqual(sends, []);
  const actual = await client.decide(definition, {});
  assert.ok(actual.ok);
  assert.deepEqual(sends, [third.id]);
  assert.deepEqual(
    plan.steps.map((step) => [step.tier, step.action]),
    [
      [JEV.id, "skip_budget"],
      [third.id, "call"],
    ],
  );
  assert.deepEqual(
    plan.steps.map((step) => step.cost),
    actual.attempts.map((attempt) => attempt.cost),
  );
  assert.equal(actual.attempts[1]?.cost?.reservedAfter, "0.06");
});

test("contextual explain reserves an admitted prefix separately in each fallback branch", async () => {
  const { definition, routing, sends, adapter, third } = contextualBudget(0.02, "timeout");
  for (const [reason, tierId] of [
    ["provider_unavailable", OPENAI.id],
    ["timeout", third.id],
  ] as const) {
    const client = new urim.UrimClient({ routing, adapters: [adapter(reason)] });
    const plan = client.explain(definition, {});
    assert.ok(plan.ok);
    assert.deepEqual(
      plan.steps.map((step) => step.tier),
      [JEV.id],
    );
    const choice = plan.steps[0]?.onFailure?.find((branch) => branch.reason === reason);
    assert.ok(choice);
    assert.deepEqual(
      choice.steps.map((step) => [step.tier, step.action]),
      [[tierId, "call"]],
    );
    const actual = await client.decide(definition, {});
    assert.ok(actual.ok);
    assert.deepEqual(sends.splice(0), [JEV.id, tierId]);
    assert.deepEqual(
      [plan.steps[0]?.cost, ...choice.steps.map((step) => step.cost)],
      actual.attempts.map((a) => a.cost),
    );
    assert.equal(choice.steps[0]?.cost?.reservedBefore, "0.02");
    assert.equal(choice.steps[0]?.cost?.reservedAfter, "0.08");
  }
});

test("a large price can skip to a cheaper tier only when budget fallback is explicit", async () => {
  const s = setup();
  s.policy.cost.prices.entries[JEV.id].perCall = 0.2;
  s.adapter.sendCompiled = async (c: any) => {
    s.calls.push(c);
    return s.reply(c, 0.9);
  };
  let r = await client(s).decide(s.def, {}, s.policy);
  assert.ok(r.ok);
  assert.equal(s.calls.length, 1);
  assert.equal(r.envelope.fallback?.reason, "budget");
  assert.equal(r.attempts[0]?.cost?.billing, "not_dispatched");
  const no = setup();
  no.policy.cost.prices.entries[JEV.id].perCall = 0.2;
  no.policy.on = no.policy.on.filter((v: string) => v !== "budget");
  r = await client(no).decide(no.def, {}, no.policy);
  assert.equal(r.error?.type, "budget");
  assert.equal(no.calls.length, 0);
  const plan = client(no).explain(no.def, {}, no.policy);
  assert.ok(plan.ok);
  assert.equal(plan.steps[0]?.action, "stop_budget");
});
test("charged-before-timeout simulation retains exposure and prevents a second admission", async () => {
  const s = setup();
  s.policy.targets[0].timeoutMs = 5;
  let charged = 0;
  s.adapter.sendCompiled = async () => {
    s.calls.push(null);
    charged++;
    return await new Promise(() => {});
  };
  const r = await client(s, { now: () => 0 }).decide(s.def, {}, s.policy, { deadlineMs: 100 });
  assert.equal(r.error?.type, "budget");
  assert.equal(charged, 1);
  assert.equal(r.attempts[0]?.cost?.reservedAfter, "0.06");
  assert.equal(r.attempts[0]?.cost?.billing, "unknown");
});
test("pre-call deadline and cancellation never reserve or invoke the adapter", async () => {
  const s = setup();
  let tick = 0;
  const r = await client(s, { now: () => (tick++ === 0 ? 0 : 100) }).decide(s.def, {}, s.policy, {
    deadlineMs: 50,
  });
  assert.equal(s.calls.length, 0);
  assert.equal(r.error?.type, "all_tiers_failed");
  assert.ok(r.attempts.every((a) => a.cost?.reservedAfter === "0" && a.timing?.dispatchStarted === false));
  const c = new AbortController();
  c.abort();
  const before = await client(s).decide(s.def, {}, s.policy, { signal: c.signal });
  assert.equal(before.error?.type, "cancelled");
  assert.equal(before.attempts.length, 0);
});
test("total-bound timer is distinct from allocation and prevents later sends", async () => {
  const s = setup();
  delete s.policy.cost;
  s.policy.targets[0].timeoutMs = 100;
  s.adapter.sendCompiled = async () => {
    s.calls.push(null);
    return await new Promise(() => {});
  };
  const r = await client(s, { now: () => 0 }).decide(s.def, {}, s.policy, { deadlineMs: 5 });
  assert.equal(s.calls.length, 1);
  assert.equal(r.error?.type, "all_tiers_failed");
  assert.equal(r.attempts[0]?.timing?.timeoutScope, "total");
  assert.equal(r.attempts[1]?.timing?.totalRemainingMs, 0);
});
for (const patch of [
  { maxCost: -1 },
  { maxCost: NaN },
  { maxCost: true },
  { currency: "" },
  { mode: ["total_estimated_exposure"] },
])
  test("invalid cost config rejects without I/O: " + JSON.stringify(patch), async () => {
    const s = setup();
    Object.assign(s.policy.cost, patch);
    const r = await client(s).decide(s.def, {}, s.policy);
    assert.equal(r.error?.type, "invalid_definition");
    assert.equal(s.calls.length, 0);
  });
test("compiled bytes are an explicit input proxy and per-call prices take precedence", async () => {
  const s = setup();
  const row = s.policy.cost.prices.entries[JEV.id];
  delete row.perCall;
  row.perMInputTokens = 1;
  s.policy.cost.maxCost = 1;
  const r = await client(s).decide(s.def, { text: "😀" }, s.policy);
  assert.ok(r.ok);
  const bytes = Buffer.byteLength(JSON.stringify(s.calls[0].wire.body));
  assert.equal(r.attempts[0]?.cost?.inputBytes, bytes);
  assert.equal(r.attempts[0]?.cost?.estimate, String(bytes / 1000000));
  assert.equal(r.attempts[0]?.projection?.usage.inputTokens, 1);
  const flat = setup();
  flat.policy.cost.mode = "per_attempt_estimate";
  flat.policy.cost.prices.entries[JEV.id].perMInputTokens = 1000;
  const f = await client(flat).decide(flat.def, {}, flat.policy);
  assert.ok(f.ok);
  assert.equal(f.attempts[0]?.cost?.source, "per_call");
  assert.equal(f.attempts[0]?.cost?.inputBytes, null);
});
test("price snapshots and provenance survive preparation and equality across callbacks", async () => {
  const s = setup();
  s.policy.cost.prices.entries[JEV.id].source = "synthetic-row";
  const def = urim.defineResolvedDecision({
    ...s.def,
    prepare: (x) => {
      s.policy.cost.prices.entries[JEV.id].perCall = 0;
      return x;
    },
  });
  const r = await client(s).decide(def, {}, s.policy);
  assert.equal(r.error?.type, "budget");
  assert.equal(r.attempts[0]?.cost?.estimate, "0.06");
  assert.equal(r.attempts[0]?.cost?.priceSource, "synthetic-row");
});
test("reader rejects corrupted exposure arithmetic, chain, timing and started facts", async () => {
  const s = setup();
  s.policy.cost.mode = "per_attempt_estimate";
  const r = await client(s).decide(s.def, {}, s.policy);
  assert.ok(r.ok);
  for (const change of [
    (v: any) => (v.attempts[0].cost.reservedAfter = "0"),
    (v: any) => (v.attempts[1].cost.reservedBefore = "0"),
    (v: any) => (v.attempts[0].cost.unknownAfter = 1),
    (v: any) => (v.attempts[0].cost.estimate = 0.06),
    (v: any) => (v.attempts[0].timing.dispatchStarted = false),
    (v: any) => (v.attempts[0].timing.effectiveTimeoutMs = true),
  ]) {
    const value: any = structuredClone(r.envelope);
    change(value);
    assert.equal(urim.readDecisionEnvelope(value).ok, false);
  }
});
test("reader accepts equivalent price provenance regardless of JSON object key order", async () => {
  const s = setup();
  s.policy.cost.mode = "per_attempt_estimate";
  const r = await client(s).decide(s.def, {}, s.policy);
  assert.ok(r.ok);
  const v: any = structuredClone(r.envelope);
  const p = v.attempts[1].cost.priceTable;
  v.attempts[1].cost.priceTable = {
    url: p.url,
    asOf: p.asOf,
    id: p.id,
  };
  assert.ok(urim.readDecisionEnvelope(v).ok);
});
test("deadline revalidated at adapter entry prevents a delayed start from reserving", async () => {
  const s = setup();
  const times = [0, 0, 100, 100, 100, 100, 100, 100];
  const r = await client(s, { now: () => times.shift() ?? 100 }).decide(s.def, {}, s.policy, {
    deadlineMs: 50,
  });
  assert.equal(s.calls.length, 0);
  assert.ok(r.attempts.every((a) => a.cost?.reservedAfter === "0" && !a.timing?.dispatchStarted));
});

test("target summary groups repeats with bounded row visits", async () => {
  const { summarizeTarget } = await import("../src/eval-cli.ts");
  const { policy, def } = setup();
  let visits = 0;
  const cases = Array.from({ length: 80 }, (_, index) => ({
    caseId: String(index),
    input: {},
    expected: null,
  }));
  const rows = cases.map(({ caseId }) => ({
    get caseId() {
      visits++;
      return caseId;
    },
    target: policy.targets[0].tierId,
    repeat: 1,
    status: "answered",
    observed: {},
    expected: null,
    match: null,
    complete: true,
    model: { returned: "fixture", resolved: "fixture" },
    request: null,
  })) as import("../src/eval-cli.ts").Trial[];

  const summary = summarizeTarget({ target: policy.targets[0], decision: def }, rows, cases, 1);
  assert.equal(summary.completeRepeatCases, cases.length);
  assert.ok(visits <= 5 * rows.length, String(visits));
});

test("reject malformed fallback and price data before binding the client", () => {
  const { policy, adapter, calls } = setup();
  const { cost } = policy;
  const { prices } = cost;
  const misspelled = { ...prices.entries, [JEV.id]: { currency: "USD", perCal: 0.06 } };
  for (const patch of [
    { on: { provider_unavailable: false } },
    { on: "" },
    { cost: { ...cost, maxCosts: 0 } },
    { cost: { ...cost, prices: { ...prices, entry: {} } } },
    { cost: { ...cost, prices: { ...prices, entries: misspelled } } },
  ]) {
    const routing = { ...policy, ...patch };
    const expected = { type: urim.ErrorCode.InvalidDefinition };
    assert.throws(() => urim.RoutingPolicy.fromJSON(routing), expected, JSON.stringify(patch));
    assert.throws(() => new urim.UrimClient({ routing, adapters: [adapter] }), expected);
  }
  assert.equal(calls.length, 0);
});

test("price maps keep application tier keys and unknown rates", () => {
  const { policy } = setup();
  const entry = {
    currency: "USD",
    perMInputTokens: null,
    source: null,
  };
  policy.cost.prices.entries["app/other@1"] = entry;
  const imported = urim.RoutingPolicy.fromJSON(policy);
  assert.deepEqual(imported.cost?.prices?.entries["app/other@1"], entry);
  assert.deepEqual(imported.on, policy.on);
});

test("client and advanced policy snapshots reject hidden costs before dispatch", async () => {
  for (const field of ["cost", "perCall"]) {
    const { def, policy, adapter, calls } = setup();
    policy.cost.maxCost = 0;
    const owner = field === "cost" ? policy : policy.cost.prices.entries[JEV.id];
    Object.defineProperty(owner, field, { enumerable: false });

    const expected = { type: urim.ErrorCode.InvalidDefinition };
    assert.throws(() => urim.RoutingPolicy.fromJSON(policy), expected);
    assert.throws(() => new urim.UrimClient({ routing: policy, adapters: [adapter] }), expected);

    const result = await urim.createPolicyClient({ adapters: [adapter] }).decide(def, {}, policy);
    assert.ok(!result.ok);
    assert.equal(result.error.type, expected.type);
    assert.equal(calls.length, 0);
  }
});

test("a cycle cannot enter a routing policy", () => {
  const { policy } = setup();
  policy.on = [policy];
  const expected = { type: urim.ErrorCode.InvalidDefinition };
  assert.throws(() => urim.RoutingPolicy.fromJSON(policy), expected);
  assert.throws(() => new urim.UrimClient({ routing: policy }), expected);
});
