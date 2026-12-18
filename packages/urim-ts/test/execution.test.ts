import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as urim from "../src/index.ts";
import { httpAdapter, openaiDecisions } from "../src/adapters/index.ts";
import { JEV, OPENAI } from "./fixtures.ts";
import { FAKE_SYSTEMONE, FAKE_ENV } from "./fake-systemone.ts";
const input = {
  parse: (value: unknown) => ({ ok: true as const, value }),
  toJSONSchema: () => ({ type: "object" }),
};
const questions = [
  {
    id: "flag",
    kind: "binary" as const,
    instructions: "Flag?",
    criteria: null,
  },
];
const profile = (t: typeof JEV) => ({
  id: "synthetic",
  revision: "1",
  profile: "urim/poc-1",
  adapterRevision: "urim/request-1",
  provider: t.provider,
  family: t.camp,
  model: t.model === "jev" ? "jev-1.14.0" : t.model,
  endpoint: `https://example.invalid/v1/${t.camp}`,
  apiVersion: null,
  featureHeaders: {},
  support: "supported",
  questionKinds: ["binary", "choice", "ordinal"],
  maxQuestions: 10,
  maxChoiceOptions: 10,
  maxOrdinalLevels: 10,
  sources: ["https://example.invalid/synthetic"],
});
function setup() {
  const def = urim.defineResolvedDecision({
    contract: "quality@1.0.0",
    tiers: [JEV, OPENAI],
    input,
    questions,
  });
  const policy: any = {
    targets: def.tiers.map((t) => ({
      tierId: t.id,
      capability: profile(t),
      endpoint: profile(t).endpoint,
      quality: [
        {
          questionId: "flag",
          metric: "binary_margin_v1",
          cutoff: 0.7,
        },
      ],
    })),
    on: ["acceptance_failed"],
  };
  const calls: any[] = [];
  const adapter: any = {
    provider: "*",
    sendCompiled: async (c: any) => {
      calls.push(c);
      const p = calls.length === 1 ? 0.6 : 0.9;
      return {
        status: 200,
        headers: {},
        latencyMs: 0,
        body: {
          model: c.request.model,
          usage: { input_tokens: 1, output_tokens: 1 },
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
      };
    },
  };
  return {
    def,
    policy,
    calls,
    adapter,
  };
}
test("quality client is explicitly exported", () => {
  assert.equal(typeof (urim as any).createPolicyClient, "function");
});
test("low named metric advances inside the real ordered attempt loop", async () => {
  const { def, policy, calls, adapter } = setup();
  const r = await (urim as any).createPolicyClient({ adapters: [adapter] }).decide(def, {}, policy);
  assert.equal(r.ok, true);
  assert.equal(calls.length, 2);
  assert.deepEqual(
    r.attempts.map((a: any) => a.outcome),
    ["acceptance_failed", "ok"],
  );
  assert.equal(r.attempts[0].projection.outcomes[0].status, "abstained");
  assert.equal(r.attempts[0].assessments[0].value, 0.2);
  assert.equal(r.envelope.fallback.reason, "acceptance_failed");
  assert.ok(urim.readDecisionEnvelope(r.envelope).ok);
});
export { setup, profile, input, questions };
const client = (s: ReturnType<typeof setup>, extra: any = {}) =>
  urim.createPolicyClient({ adapters: [s.adapter], ...extra });
for (const cutoff of [undefined, null, 0, 0.2])
  test("absent/null/inclusive cutoff passes through: " + cutoff, async () => {
    const s = setup();
    for (const t of s.policy.targets)
      t.quality =
        cutoff === undefined
          ? []
          : [
              {
                questionId: "flag",
                metric: "binary_margin_v1",
                cutoff,
              },
            ];
    const r = await client(s).decide(s.def, {}, s.policy);
    assert.ok(r.ok);
    assert.equal(s.calls.length, 1);
  });
for (const patch of [
  { metric: "native_confidence" },
  { metric: "calibrated" },
  { cutoff: -0.1 },
  { cutoff: 1.1 },
  { cutoff: NaN },
  { cutoff: true },
  { questionId: "absent" },
])
  test("incompatible/malformed rule rejects before I/O: " + JSON.stringify(patch), async () => {
    const s = setup();
    Object.assign(s.policy.targets[0].quality[0], patch);
    const r = await client(s).decide(s.def, {}, s.policy);
    assert.equal(r.error?.type, "invalid_definition");
    assert.equal(s.calls.length, 0);
  });
test("quality failure stops without configured quality fallback and exhaustion stays typed", async () => {
  const s = setup();
  s.policy.on = [];
  let r = await client(s).decide(s.def, {}, s.policy);
  assert.equal(r.error?.type, "acceptance_failed");
  assert.equal(s.calls.length, 1);
  assert.ok(r.envelope);
  const e = setup();
  for (const t of e.policy.targets) t.quality[0].cutoff = 1;
  r = await client(e).decide(e.def, {}, e.policy);
  assert.equal(r.error?.type, "acceptance_failed");
  assert.equal(e.calls.length, 2);
  assert.ok(r.envelope);
  assert.ok(urim.readDecisionEnvelope(r.envelope).ok);
});
test("metric unavailable remains null and fails a real cutoff, not absence of a cutoff", () => {
  const outcomes: any = [
    {
      id: "c",
      status: "answered",
      answer: {
        kind: "choice",
        confidence: {
          value: null,
          source: null,
          formula: null,
          nativeValue: 0,
        },
      },
    },
  ];
  assert.deepEqual(
    urim.evaluateQuality(outcomes, [
      {
        questionId: "c",
        metric: "native_confidence",
        cutoff: 0,
      },
    ]).rejectedIds,
    ["c"],
  );
  const r = urim.evaluateQuality(outcomes, [
    {
      questionId: "c",
      metric: "native_confidence",
      cutoff: null,
    },
  ]);
  assert.equal(r.assessments[0]?.value, null);
  assert.equal(r.assessments[0]?.passes, true);
});
test("strict refusal stops or explicitly falls back; partial keeps answered siblings", async () => {
  for (const acceptance of ["strict", "partial"]) {
    const s = setup();
    const def = urim.defineResolvedDecision({
      ...s.def,
      tiers: [OPENAI, JEV],
      questions: [...questions, { ...questions[0]!, id: "sibling" }],
    });
    s.policy.acceptance = acceptance;
    s.policy.on = [];
    s.policy.targets.forEach((t: any) => (t.quality = []));
    s.adapter.sendCompiled = async (c: any) => {
      s.calls.push(c);
      return {
        status: 200,
        headers: {},
        latencyMs: 0,
        body: {
          model: c.request.model,
          usage: { input_tokens: 1, output_tokens: 0 },
          answers: [
            {
              name: "flag",
              type: "predicate",
              probability: 0.9,
            },
            { name: "sibling", type: "refusal" },
          ],
        },
      };
    };
    const r = await client(s).decide(def, {}, s.policy);
    assert.equal(r.ok, acceptance === "partial");
    assert.equal(s.calls.length, 1);
    assert.equal(r.envelope?.outcomes[0]?.status, "answered");
    assert.equal(r.envelope?.outcomes[1]?.status, "refused");
  }
});
test("unsupported skipping is explicit, observable and never a transport outage", async () => {
  const s = setup();
  s.policy.targets[0].capability.support = "unsupported";
  s.policy.skipUnsupported = true;
  // second response from the adapter is high quality even though it is the first actual call
  const send = s.adapter.sendCompiled;
  s.adapter.sendCompiled = (c: any, io: any) => {
    s.calls.push(null);
    return send(c, io);
  };
  const r = await client(s).decide(s.def, {}, s.policy);
  assert.ok(r.ok);
  assert.deepEqual(
    r.attempts.map((a) => a.outcome),
    ["skipped_unsupported", "ok"],
  );
  assert.equal(r.envelope.fallback?.reason, "unsupported");
  assert.ok(urim.readDecisionEnvelope(r.envelope).ok);
  const no = setup();
  no.policy.targets[0].capability = null;
  const rejected = await client(no).decide(no.def, {}, no.policy);
  assert.equal(rejected.error?.type, "invalid_definition");
  assert.equal(no.calls.length, 0);
});
test("schema/preparation runs once, with input and policy captured before first I/O", async () => {
  const s = setup();
  let parses = 0,
    prepares = 0;
  const state = { text: "before" };
  const def = urim.defineResolvedDecision({
    ...s.def,
    input: {
      ...input,
      parse: (v) => {
        parses++;
        return { ok: true, value: v };
      },
    },
    prepare: (v) => {
      prepares++;
      return v;
    },
  });
  const send = s.adapter.sendCompiled;
  s.adapter.sendCompiled = (c: any, io: any) => {
    state.text = "after";
    s.policy.targets[1].quality[0].cutoff = 1;
    return send(c, io);
  };
  const r = await client(s).decide(def, state, s.policy);
  assert.ok(r.ok);
  assert.equal(parses, 1);
  assert.equal(prepares, 1);
  assert.equal(s.calls[1].request.state.text, "before");
  assert.equal(Object.isFrozen(state), false);
});
test("input failure and duplicate/missing targets stop before I/O", async () => {
  const s = setup();
  const def = urim.defineResolvedDecision({
    ...s.def,
    prepare: () => {
      throw Error("private sentinel");
    },
  });
  const r = await client(s).decide(def, {}, s.policy);
  assert.equal(r.error?.type, "invalid_input");
  assert.equal(JSON.stringify(r).includes("private sentinel"), false);
  assert.equal(s.calls.length, 0);
  for (const targets of [[], [s.policy.targets[0], s.policy.targets[0]]]) {
    const r = await client(s).decide(s.def, {}, { ...s.policy, targets });
    assert.equal(r.error?.type, "invalid_definition");
  }
});
test("technical fallback stays configured; unknown programming defects stop", async () => {
  for (const kind of ["provider_unavailable", "internal"] as const) {
    const s = setup();
    s.policy.on = ["provider_unavailable"];
    const send = s.adapter.sendCompiled;
    let first = true;
    s.adapter.sendCompiled = (c: any, io: any) => {
      if (first) {
        first = false;
        s.calls.push(null);
        throw new urim.UrimError(kind, "synthetic");
      }
      return send(c, io);
    };
    const r = await client(s).decide(s.def, {}, s.policy);
    assert.equal(r.ok, kind === "provider_unavailable");
    if (!r.ok) assert.equal(r.error.type, "internal");
  }
});
test("cancelled call and spent total deadline never start a later tier", async () => {
  const s = setup(),
    ctl = new AbortController();
  ctl.abort();
  let r = await client(s).decide(s.def, {}, s.policy, { signal: ctl.signal });
  assert.equal(r.error?.type, "cancelled");
  assert.equal(s.calls.length, 0);
  const h = setup();
  h.policy.on = ["timeout"];
  h.adapter.sendCompiled = () => {
    h.calls.push(null);
    return new Promise(() => {});
  };
  r = await client(h, { now: () => 0 }).decide(h.def, {}, h.policy, { deadlineMs: 5 });
  assert.equal(r.error?.type, "all_tiers_failed");
  assert.deepEqual(
    r.attempts.map((a) => a.outcome),
    ["timeout", "timeout"],
  );
  assert.equal(h.calls.length, 1);
  const c = setup(),
    during = new AbortController();
  c.adapter.sendCompiled = async () => {
    c.calls.push(null);
    during.abort();
    throw Error("private");
  };
  r = await client(c).decide(c.def, {}, c.policy, { signal: during.signal });
  assert.equal(r.error?.type, "cancelled");
  assert.equal(c.calls.length, 1);
  assert.equal(r.attempts.length, 1);
  assert.equal(r.attempts[0]?.outcome, "cancelled");
});
test("Production fails closed; legacy-only adapters cannot silently re-encode", async () => {
  const s = setup();
  assert.throws(
    () => client(s, { mode: "prod" }),
    (e) => e instanceof urim.UrimError && e.type === "lock_violation",
  );
  const r = await client(s, {
    adapters: [
      {
        provider: "*",
        send: () => {
          throw Error("must not send");
        },
      },
    ],
  }).decide(s.def, {}, s.policy);
  assert.equal(r.error?.type, "invalid_definition");
  assert.equal(s.calls.length, 0);
});
test("Decision envelope reader rejects corrupt metric evidence and quality tags without projection", async () => {
  const s = setup();
  const r = await client(s).decide(s.def, {}, s.policy);
  assert.ok(r.ok);
  for (const corrupt of [
    (v: any) => (v.attempts[0].assessments[0].value = 0.9),
    (v: any) => (v.attempts[0].assessments[0].passes = true),
    (v: any) => delete v.attempts[0].projection,
    (v: any) => (v.attempts[0].error.status = 0),
    (v: any) => (v.attempts[0].capability.digest = null),
  ]) {
    const v: any = structuredClone(r.envelope);
    corrupt(v);
    assert.equal(urim.readDecisionEnvelope(v).ok, false);
  }
});
test("consumer interpretation runs once after acceptance, its exception never starts fallback", async () => {
  const s = setup();
  s.policy.targets.forEach((t: any) => (t.quality = []));
  let interpreted = 0;
  await assert.rejects(async () => {
    const r = await client(s).decide(s.def, {}, s.policy);
    assert.ok(r.ok);
    interpreted++;
    throw Error("consumer defect");
  }, /consumer defect/);
  assert.equal(interpreted, 1);
  assert.equal(s.calls.length, 1);
});
test("actual HTTP adapter sends compiled conditional scope and uses structured transport fallback", async () => {
  const { httpAdapter, openaiDecisions } = await import("../src/adapters/index.ts");
  const primary = JEV;
  const s = setup();
  const def = urim.defineResolvedDecision({ ...s.def, tiers: [primary, OPENAI] });
  const policy: any = {
    targets: def.tiers.map((t) => {
      const capability = {
        ...profile(t),
        apiVersion: "synthetic-preview",
        featureHeaders: { "x-feature-mode": "synthetic" },
      };
      return {
        tierId: t.id,
        capability,
        endpoint: capability.endpoint,
        apiVersion: capability.apiVersion,
        featureHeaders: capability.featureHeaders,
      };
    }),
    on: ["provider_unavailable"],
  };
  const requests: any[] = [];
  const fetchFn: any = async (url: any, init: any) => {
    requests.push({ url, init });
    assert.equal(init.redirect, "error");
    assert.equal(init.headers["x-feature-mode"], "synthetic");
    assert.equal(init.headers.authorization, "Bearer synthetic-key");
    const body = JSON.parse(init.body);
    if (requests.length === 1) {
      assert.deepEqual(body.questions.flag, { type: "noul", instructions: "Flag?" });
      throw new TypeError("synthetic", { cause: Object.assign(new Error("socket"), { code: "ECONNRESET" }) });
    }
    assert.deepEqual(body.input, [
      {
        type: "message",
        role: "user",
        content: [{ type: "input_json", data: { text: "prepared" } }],
      },
    ]);
    assert.deepEqual(body.questions, [
      {
        name: "flag",
        type: "predicate",
        instructions: "Flag?",
      },
    ]);
    return new Response(
      JSON.stringify({
        model: "returned-model",
        usage: { input_tokens: 2, output_tokens: 0 },
        answers: [
          {
            name: "flag",
            type: "predicate",
            probability: 0.95,
          },
        ],
      }),
      { headers: { "content-type": "application/json", "x-request-id": "synthetic-rid" } },
    );
  };
  const r = await urim
    .createPolicyClient({
      adapters: [httpAdapter(FAKE_SYSTEMONE), openaiDecisions()],
      env: { [FAKE_ENV]: "synthetic-key", OPENAI_API_KEY: "synthetic-key" },
      fetch: fetchFn,
    })
    .decide(def, { text: "prepared" }, policy);
  assert.ok(r.ok);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].url, policy.targets[1].endpoint);
  assert.equal(r.envelope.requestIds[OPENAI.id], "synthetic-rid");
  assert.equal(r.envelope.modelIdentity.returned, "returned-model");
});
test("native metric policy on a choice uses native confidence without replacing it by top probability", async () => {
  const s = setup();
  const def = urim.defineResolvedDecision({
    ...s.def,
    questions: [
      {
        id: "c",
        kind: "choice",
        instructions: "Choose",
        options: [
          { id: "a", description: "A" },
          { id: "b", description: "B" },
        ],
      },
    ],
  });
  s.policy.targets.forEach(
    (t: any) =>
      (t.quality = [
        {
          questionId: "c",
          metric: "native_confidence",
          cutoff: 0.7,
        },
      ]),
  );
  s.adapter.sendCompiled = async (c: any) => {
    s.calls.push(c);
    const confidence = s.calls.length === 1 ? 0.6 : 0.8;
    return {
      status: 200,
      headers: {},
      latencyMs: 0,
      body: {
        model: c.request.model,
        usage: { input_tokens: 1, output_tokens: 0 },
        answers:
          c.request.family === "systemone"
            ? {
                c: {
                  type: "choice",
                  choice: "a",
                  confidence,
                  probabilities: { a: 0.9, b: 0.1 },
                },
              }
            : [
                {
                  name: "c",
                  type: "choice",
                  choice: "a",
                  confidence,
                  probabilities: [
                    { value: "a", probability: 0.9 },
                    { value: "b", probability: 0.1 },
                  ],
                },
              ],
      },
    };
  };
  const r = await client(s).decide(def, {}, s.policy);
  assert.ok(r.ok);
  assert.equal(s.calls.length, 2);
  assert.equal(r.attempts[0]?.assessments?.[0]?.value, 0.6);
});
test("Decision settlement hooks run once, isolate errors and flush joins async completion", async () => {
  const s = setup();
  const records: urim.SettledDecision[] = [];
  const errors: unknown[] = [];
  const c = client(s, {
    onSettled: async (record: urim.SettledDecision) => {
      records.push(record);
      assert.ok(Object.isFrozen(record));
      throw Error("hook defect");
    },
    onHookError: (error: unknown) => errors.push(error),
  });
  assert.ok((await c.decide(s.def, {}, s.policy)).ok);
  await c.flush();
  assert.equal(records.length, 1);
  assert.equal(errors.length, 1);
  assert.equal(records[0]?.settled, "urim/2");
});
for (const [scenario, expectedError, sends] of [
  ["unmatched compact tier", "invalid_definition", 0],
  ["invalid routing context", "invalid_input", 0],
  ["engine failure", "invalid_input", 0],
  ["engine success", null, 1],
] as const) {
  test(`UrimClient settles once after ${scenario}`, async () => {
    const s = setup();
    const definition = urim.defineDecision({
      ...s.def,
      tiers:
        scenario === "unmatched compact tier"
          ? [{ provider: JEV.provider, model: "unmatched-model" }]
          : [JEV],
    });
    const target = {
      tierId: JEV.id,
      capability: profile(JEV) as urim.CapabilityProfile,
      endpoint: profile(JEV).endpoint,
    };
    const records: urim.SettledDecision[] = [];
    const errors: [unknown, urim.SettledDecision][] = [];
    const hookError = new Error("hook defect");
    const client = new urim.UrimClient({
      routing: { targets: [target] },
      adapters: [s.adapter],
      onSettled: async (record) => {
        await new Promise<void>((resolve) => setImmediate(resolve));
        records.push(record);
        throw hookError;
      },
      onHookError: (error, record) => errors.push([error, record]),
    });
    const options =
      scenario === "invalid routing context"
        ? { routingContext: { count: Infinity } }
        : scenario === "engine failure"
          ? { deadlineMs: 0 }
          : {};
    const result = await client.decide(definition, {}, options);
    assert.equal(result.error?.type ?? null, expectedError);
    assert.equal(result.attempts.length, sends);
    assert.equal(s.calls.length, sends);
    await client.flush();
    await client.flush();
    assert.equal(records.length, 1);
    const record = records[0]!;
    assert.equal(record.result, result);
    assert.equal(record.settled, "urim/2");
    assert.ok(Object.isFrozen(record));
    assert.deepEqual(errors, [[hookError, record]]);
  });
}

for (const entry of ["factory", "constructor"] as const) {
  const credentialFixture = (fallback = false) => {
    const tiers = fallback ? [JEV, OPENAI] : [JEV];
    const definition = urim.defineResolvedDecision({
      contract: "credential-snapshot",
      tiers,
      input,
      questions,
    });
    const routing: urim.RoutingPolicy = {
      targets: tiers.map((t) => {
        const capability = profile(t) as urim.CapabilityProfile;
        return {
          tierId: t.id,
          capability,
          endpoint: capability.endpoint,
        };
      }),
      on: [urim.FailureReason.ProviderUnavailable],
    };
    return (options: Omit<urim.PolicyClientOptions, "adapters">, expected: readonly string[]) => {
      const sends: string[] = [];
      const deps: urim.PolicyClientOptions = {
        adapters: [httpAdapter(FAKE_SYSTEMONE), ...(fallback ? [openaiDecisions()] : [])],
        hookIds: { input: "test-input", transport: "test-http" },
        fetch: async (url, init) => {
          const family = new URL(String(url)).pathname.endsWith("/systemone") ? "systemone" : "decisions";
          const expectedKey = expected[sends.length];
          sends.push(family);
          assert.ok(
            expectedKey !== undefined &&
              new Headers(init?.headers).get("authorization") === `Bearer ${expectedKey}`,
          );
          if (fallback && family === "systemone") return Response.json({}, { status: 529 });
          const { model } = JSON.parse(String(init?.body));
          return Response.json({
            model,
            usage: { input_tokens: 1, output_tokens: 0 },
            answers:
              family === "systemone"
                ? { flag: { type: "noul", noul: 0.9 } }
                : [
                    {
                      name: "flag",
                      type: "predicate",
                      probability: 0.9,
                    },
                  ],
          });
        },
        ...options,
      };
      if (entry === "constructor") {
        const client = new urim.UrimClient({ ...deps, routing });
        return {
          sends,
          decide: () => client.decide(definition, {}),
          emit: () => client.emit(definition),
        };
      }
      const client = urim.createPolicyClient(deps);
      return {
        sends,
        decide: () => client.decide(definition, {}, routing),
        emit: () => client.emit(definition, routing),
      };
    };
  };

  test(`credential ${entry}: ambient keys snapshot at construction and observe rotation in new clients`, async (t) => {
    const prior = process.env[FAKE_ENV];
    t.after(() => {
      if (prior === undefined) delete process.env[FAKE_ENV];
      else process.env[FAKE_ENV] = prior;
    });
    const create = credentialFixture();
    process.env[FAKE_ENV] = "mock-key-first";
    const first = create({}, ["mock-key-first"]);
    process.env[FAKE_ENV] = "mock-key-second";
    const second = create({}, ["mock-key-second"]);
    delete process.env[FAKE_ENV];
    const missing = create({}, []);
    assert.equal(first.sends.length + second.sends.length + missing.sends.length, 0);
    const results = await Promise.all([first.decide(), second.decide()]);
    assert.ok(results.every((r) => r.ok));
    assert.equal(first.sends.length + second.sends.length, 2);
    const absent = await missing.decide();
    assert.equal(absent.error?.type, "auth");
    assert.equal(missing.sends.length, 0);
  });

  test(`credential ${entry}: explicit maps stay isolated and empty never falls back`, async (t) => {
    const prior = process.env[FAKE_ENV];
    t.after(() => {
      if (prior === undefined) delete process.env[FAKE_ENV];
      else process.env[FAKE_ENV] = prior;
    });
    process.env[FAKE_ENV] = "mock-host-only";
    const create = credentialFixture();
    const env = { [FAKE_ENV]: "mock-map-first" };
    const empty: Record<string, string> = {};
    const first = create({ env }, ["mock-map-first"]);
    const missing = create({ env: empty }, []);
    env[FAKE_ENV] = "mock-map-second";
    empty[FAKE_ENV] = "mock-map-later";
    const second = create({ env }, ["mock-map-second"]);
    assert.equal(first.sends.length + second.sends.length + missing.sends.length, 0);
    const results = await Promise.all([first.decide(), second.decide()]);
    assert.ok(results.every((r) => r.ok));
    assert.equal(first.sends.length + second.sends.length, 2);
    assert.equal((await missing.decide()).error?.type, "auth");
    assert.equal(missing.sends.length, 0);
  });

  test(`credential ${entry}: provider overrides are isolated from the fallback provider and serialized data`, async () => {
    const create = credentialFixture(true);
    const env = { [FAKE_ENV]: "mock-shared-systemone", OPENAI_API_KEY: "mock-shared-decisions" };
    const credentials = { [JEV.provider]: "mock-provider-override" };
    const first = create({ env }, ["mock-shared-systemone", "mock-shared-decisions"]);
    const second = create({ env, credentials }, ["mock-provider-override", "mock-shared-decisions"]);
    credentials[JEV.provider] = "mock-later-override";
    const results = await Promise.all([first.decide(), second.decide()]);
    assert.ok(results.every((r) => r.ok));
    assert.deepEqual(first.sends, ["systemone", "decisions"]);
    assert.deepEqual(second.sends, ["systemone", "decisions"]);
    const output = JSON.stringify([results, second.emit(), urim.createExecutionLock(second.emit())]);
    for (const value of [...Object.values(env), "mock-provider-override", "mock-later-override"]) {
      assert.ok(!output.includes(value));
    }
  });

  test(`credential ${entry}: reads only the active adapter's environment name`, async () => {
    const env = {
      [FAKE_ENV]: "mock-adapter-key",
      get UNRELATED_KEY(): string {
        throw Error("unexpected environment lookup");
      },
    };
    const client = credentialFixture()({ env }, ["mock-adapter-key"]);
    assert.ok((await client.decide()).ok);
  });

  test(`credential ${entry}: no ambient process environment gives a zero-send auth failure`, async () => {
    const property = Object.getOwnPropertyDescriptor(globalThis, "process")!;
    const create = credentialFixture();
    let client: ReturnType<typeof create>;
    try {
      Object.defineProperty(globalThis, "process", { configurable: true, value: undefined });
      client = create({}, []);
    } finally {
      Object.defineProperty(globalThis, "process", property);
    }
    assert.equal((await client.decide()).error?.type, "auth");
    assert.equal(client.sends.length, 0);
  });

  test(`credential ${entry}: invalid override stops before HTTP`, async () => {
    const create = credentialFixture();
    for (const invalid of ["", " ", "mock-invalid\nkey"]) {
      const client = create(
        { env: { [FAKE_ENV]: "mock-valid-env" }, credentials: { [JEV.provider]: invalid } },
        [],
      );
      assert.equal((await client.decide()).error?.type, "auth");
      assert.equal(client.sends.length, 0);
    }
  });
}

test("typed and imported routing policies produce equivalent plans, dispatch and locks", async (t) => {
  const cases: Array<{
    rate: number | string | null;
    firstReply: number;
    secondReply?: number;
    cancelled?: boolean;
    ruleId: string | null;
    ineligible?: string[];
    lockHash: string;
    order: Array<"jev" | "economy" | "openai">;
    error: string | null;
  }> = JSON.parse(readFileSync(new URL("../../conformance/routing-cases.json", import.meta.url), "utf8"));
  const economy = urim.tier({
    provider: "synthetic-economy",
    model: "fixture",
    version: "1",
    camp: "systemone",
    questionTypes: ["choice"],
  });
  // The synthetic tier has a fixture descriptor so the same scoped policy can be bound in a production lock.
  const descriptors = urim.DESCRIPTORS as Record<string, urim.Descriptor>;
  descriptors[economy.provider] = { ...FAKE_SYSTEMONE, provider: economy.provider };
  t.after(() => {
    delete descriptors[economy.provider];
  });
  const definition = urim.defineDecision({
    contract: "support.triage",
    input,
    tiers: [JEV, OPENAI, economy],
    questions: [
      {
        id: "team",
        kind: "choice",
        instructions: "Choose the support team.",
        options: [
          { id: "billing", description: "Payments" },
          { id: "technical", description: "Technical issues" },
          { id: "fraud", description: "Suspected fraud" },
        ],
      },
    ],
  });
  const fields = { site: { callsPerMinute: "site.callsPerMinute" } };
  for (const scenario of cases) {
    const target = (tier: typeof JEV, name: string): urim.RoutingTarget => {
      const profileForTier = profile(tier) as urim.CapabilityProfile;
      const capability = scenario.ineligible?.includes(name)
        ? { ...profileForTier, support: "unknown" as const }
        : profileForTier;
      return {
        tierId: tier.id,
        capability,
        endpoint: capability.endpoint,
      };
    };
    const jevTarget = target(JEV, "jev"),
      economyTarget = target(economy, "economy"),
      openaiTarget = target(OPENAI, "openai");
    const options = { skipUnsupported: scenario.ineligible !== undefined };
    const earlier = {
      id: "highVolume",
      field: fields.site.callsPerMinute,
      atLeast: 500,
      tierId: economy.id,
    };
    const later = {
      id: "overlapping",
      field: fields.site.callsPerMinute,
      atLeast: 600,
      tierId: JEV.id,
    };
    const declarative = {
      ...options,
      targets: [jevTarget, openaiTarget, economyTarget],
      selection: {
        rules: [earlier, later],
        otherwise: JEV.id,
        onFailure: [{ reason: urim.FailureReason.ProviderUnavailable, tierId: OPENAI.id }],
      },
    } satisfies urim.RoutingPolicy;
    const imported = urim.RoutingPolicy.fromJSON(JSON.parse(JSON.stringify(declarative)));
    if (scenario === cases[0]) {
      for (const bad of [
        { ...earlier, field: "site..callsPerMinute" },
        { ...earlier, atLeast: "500" },
        { ...earlier, tierId: "missing-target" },
        { ...earlier, field: "site" },
      ]) {
        assert.throws(
          () =>
            urim.RoutingPolicy.fromJSON({
              ...declarative,
              selection: { ...declarative.selection, rules: [bad, later] },
            }),
          { type: "invalid_definition" },
        );
      }
      const invalid = [
        { ...declarative, targets: [...declarative.targets, jevTarget] },
        {
          ...declarative,
          targets: [...declarative.targets, { ...jevTarget, endpoint: "https://other.invalid" }],
        },
        { ...declarative, selection: { ...declarative.selection, otherwise: "missing-target" } },
        {
          ...declarative,
          selection: { ...declarative.selection, rules: [earlier, { ...later, id: earlier.id }] },
        },
        {
          ...declarative,
          selection: { ...declarative.selection, onFailure: [{ reason: "auth", tierId: OPENAI.id }] },
        },
        {
          ...declarative,
          selection: {
            ...declarative.selection,
            onFailure: [{ reason: "timeout", tierId: "missing-target" }],
          },
        },
        {
          ...declarative,
          selection: {
            ...declarative.selection,
            onFailure: [...declarative.selection.onFailure, ...declarative.selection.onFailure],
          },
        },
      ];
      for (const policy of invalid) {
        assert.throws(() => urim.RoutingPolicy.fromJSON(policy), { type: urim.ErrorCode.InvalidDefinition });
      }
    }
    const ids: string[] = [];
    for (const routing of [declarative, imported]) {
      const sends: string[] = [];
      const deps = {
        routing,
        now: () => 0,
        hookIds: { input: "triage-input", clock: "triage-clock" },
        adapters: [
          {
            provider: "*",
            revision: "triage-mock-v1",
            async sendCompiled(compiled: urim.CompiledRequest) {
              const { family, model, state } = compiled.request;
              assert.deepEqual(state, { text: "I was charged twice." });
              assert.ok(!JSON.stringify(compiled.wire.body).includes("callsPerMinute"));
              sends.push(family === "decisions" ? "openai" : model === "fixture" ? "economy" : "jev");
              const status = sends.length === 1 ? scenario.firstReply : (scenario.secondReply ?? 200);
              const probabilities = {
                billing: 0.8,
                technical: 0.15,
                fraud: 0.05,
              };
              const base = {
                type: "choice",
                choice: "billing",
                confidence: 0.65,
              };
              const answers =
                family === "systemone"
                  ? { team: { ...base, probabilities } }
                  : [
                      {
                        ...base,
                        name: "team",
                        probabilities: Object.entries(probabilities).map(([value, probability]) => ({
                          value,
                          probability,
                        })),
                      },
                    ];
              return {
                status,
                headers: {},
                latencyMs: 0,
                body: {
                  model,
                  answers,
                  usage: { input_tokens: 8, output_tokens: 0 },
                },
              };
            },
          },
        ],
      };
      const emitted = new urim.UrimClient(deps).emit(definition);
      const lock = urim.createExecutionLock(emitted);
      ids.push(lock.contract.hash);
      const client = new urim.UrimClient({
        ...deps,
        mode: "prod",
        registrations: [{ definition, lock }],
      });
      const opts = {
        ...(scenario.rate === null ? {} : { routingContext: { site: { callsPerMinute: scenario.rate } } }),
        ...(scenario.cancelled ? { signal: AbortSignal.abort() } : {}),
      };
      if (!scenario.cancelled) {
        const plan = client.explain(definition, { text: "I was charged twice." }, opts);
        assert.equal(sends.length, 0);
        if (scenario.order.length > 0) {
          assert.ok(plan.ok);
          const tiers = {
            jev: JEV.id,
            economy: economy.id,
            openai: OPENAI.id,
          };
          assert.equal(plan.steps[0]?.tier, tiers[scenario.order[0]!]);
          assert.equal(plan.routing?.ruleId ?? null, scenario.ruleId);
          if (scenario.order.length > 1) {
            const outage = plan.steps[0]?.onFailure?.find(
              (branch) => branch.reason === urim.FailureReason.ProviderUnavailable,
            );
            assert.equal(outage?.steps[0]?.tier, OPENAI.id);
          }
        }
      }
      const result = await client.decide(definition, { text: "I was charged twice." }, opts);
      assert.deepEqual(sends, scenario.order);
      assert.deepEqual(
        result.attempts.map((a) => a.tier),
        scenario.order.map(
          (name) =>
            ({
              jev: JEV.id,
              economy: economy.id,
              openai: OPENAI.id,
            })[name],
        ),
      );
      assert.equal(result.routing?.ruleId ?? null, scenario.ruleId);
      if (scenario.ineligible) {
        assert.deepEqual(
          result.routing?.skipped.map((step) => step.tierId),
          scenario.ineligible.map((name) => (name === "economy" ? economy.id : JEV.id)),
        );
      }
      assert.equal(result.error?.type ?? null, scenario.error);
      if (result.ok) {
        const outcome = result.envelope.outcomes[0];
        assert.ok(outcome?.status === "answered" && outcome.answer.kind === "choice");
        assert.equal(outcome.answer.selectedOptionId, "billing");
        assert.ok(urim.readDecisionEnvelope(result.envelope).ok);
        const fallback = result.envelope.fallback;
        assert.equal(
          fallback?.from ?? null,
          scenario.order.length > 1 ? result.routing?.primaryTierId : null,
        );
      }
      if (scenario.rate === 499 && scenario.firstReply === 200 && !scenario.cancelled) {
        const high = { site: { callsPerMinute: 612 } };
        const plan = client.explain(definition, { text: "I was charged twice." }, { routingContext: high });
        assert.ok(plan.ok);
        assert.equal(plan.steps[0]?.tier, economy.id);
        assert.equal(plan.routing?.ruleId, "highVolume");
        const [lowResult, highResult] = await Promise.all([
          client.decide(definition, { text: "I was charged twice." }, opts),
          client.decide(definition, { text: "I was charged twice." }, { routingContext: high }),
        ]);
        assert.equal(lowResult.attempts[0]?.tier, JEV.id);
        assert.equal(highResult.attempts[0]?.tier, economy.id);
        const changed = { ...declarative, selection: { ...declarative.selection, rules: [later, earlier] } };
        assert.notEqual(
          new urim.UrimClient({ ...deps, routing: changed }).emit(definition).hash,
          emitted.hash,
        );
      }
    }
    assert.deepEqual(ids, [scenario.lockHash, scenario.lockHash]);
  }
});

test("client deadline default applies and null explicitly disables it", async () => {
  const s = setup();
  s.adapter.sendCompiled = () => {
    s.calls.push(null);
    return new Promise(() => {});
  };
  s.policy.on = ["timeout"];
  // Preparation is covered separately; here only the actual default timer spends the budget.
  const r = await client(s, { deadlineMs: 5, now: () => 0 }).decide(s.def, {}, s.policy);
  assert.equal(r.error?.type, "all_tiers_failed");
  assert.equal(s.calls.length, 1);
  assert.deepEqual(
    r.attempts.map((a) => a.outcome),
    ["timeout", "timeout"],
  );
  assert.deepEqual(
    r.attempts.map((a) => a.timing?.dispatchStarted),
    [true, false],
  );
  const good = setup();
  assert.ok(
    (await client(good, { deadlineMs: 1 }).decide(good.def, {}, good.policy, { deadlineMs: null })).ok,
  );
});
for (const stage of ["schema", "prepare"])
  test("default total deadline includes " + stage + " before any dispatch", async () => {
    const s = setup();
    let clock = 0;
    const def = urim.defineResolvedDecision({
      ...s.def,
      input: {
        ...input,
        parse: (value) => {
          if (stage === "schema") clock = 6;
          return input.parse(value);
        },
      },
      prepare: (value) => {
        if (stage === "prepare") clock = 6;
        return value;
      },
    });
    s.policy.on = ["timeout"];
    s.policy.cost = {
      mode: "total_estimated_exposure",
      currency: "USD",
      maxCost: 1,
      prices: {
        id: "synthetic-preparation",
        asOf: "2026-11-16",
        url: "https://example.invalid/prices",
        entries: Object.fromEntries(def.tiers.map((t) => [t.id, { perCall: 0.06, currency: "USD" }])),
      },
    };
    const r = await client(s, { deadlineMs: 5, now: () => clock }).decide(def, {}, s.policy);
    assert.equal(r.error?.type, "all_tiers_failed");
    assert.equal(s.calls.length, 0);
    assert.deepEqual(
      r.attempts.map((a) => a.outcome),
      ["timeout", "timeout"],
    );
    assert.ok(r.attempts.every((a) => a.timing?.dispatchStarted === false));
    assert.ok(r.attempts.every((a) => a.cost?.reservedAfter === "0" && a.cost.unknownAfter === 0));
  });
test("raw capture changes retention, not quality assessments or acceptance", async () => {
  const a = setup(),
    b = setup();
  b.policy.captureRaw = true;
  const x = await client(a).decide(a.def, {}, a.policy),
    y = await client(b).decide(b.def, {}, b.policy);
  assert.ok(x.ok && y.ok);
  assert.equal("raw" in x.envelope, false);
  assert.equal("raw" in y.envelope, true);
  assert.deepEqual(x.envelope.outcomes, y.envelope.outcomes);
  assert.deepEqual(
    x.attempts.map((a) => a.assessments),
    y.attempts.map((a) => a.assessments),
  );
});

test("ordered routing rejects a terminal error in the fallback list before dispatch", async () => {
  const s = setup();
  const policy: urim.RoutingPolicy = {
    targets: s.policy.targets,
    // @ts-expect-error Auth cannot select another tier, even if loaded from untyped JSON.
    on: [urim.ErrorCode.Auth],
  };
  const result = await client(s).decide(s.def, {}, policy);
  assert.equal(result.error?.type, urim.ErrorCode.InvalidDefinition);
  assert.equal(s.calls.length, 0);
});

test("reject malformed policy data at import, before compact binding", () => {
  const { policy } = setup();
  for (const mutate of [
    (t: typeof policy) => { t.targets[0].capability.questionKinds = ["typo"]; },
    (t: typeof policy) => { t.targets[0].capability.unknownField = "typo"; },
    (t: typeof policy) => { delete t.targets[0].capability; },
    (t: typeof policy) => { t.skipUnsupported = "false"; },
    (t: typeof policy) => { t.targets[0].quality[0].unknown = true; },
  ]) {
    const input = structuredClone(policy);
    mutate(input);
    assert.throws(() => urim.RoutingPolicy.fromJSON(input), { type: urim.ErrorCode.InvalidDefinition });
  }
});

for (const reason of ["missing adapter", "bad context"]) {
  test("static preflight matches decision for " + reason, async () => {
    const { policy, def, adapter, calls } = setup();
    const records: urim.SettledDecision[] = [];
    const client = new urim.UrimClient({
      routing: policy,
      adapters: reason === "missing adapter" ? [] : [adapter],
      onSettled: (record) => { records.push(record); },
    });
    const options = reason === "bad context" ? { routingContext: { count: Infinity } } : {};
    const plan = client.explain(def, {}, options);
    const result = await client.decide(def, {}, options);
    await client.flush();

    assert.equal(result.error?.type, reason === "bad context" ? "invalid_input" : "invalid_definition");
    assert.equal(plan.ok, false);
    if (!plan.ok) assert.equal(plan.error.type, result.error?.type);
    assert.equal(records.length, 1);
    assert.equal(calls.length, 0);
  });
}

test("import a default endpoint from a serialized Python routing target", () => {
  const { policy } = setup();
  const raw = structuredClone(policy);
  raw.targets[0].endpoint = null;
  const imported = urim.RoutingPolicy.fromJSON(raw);
  assert.equal(imported.targets[0]?.endpoint, null);

  raw.targets[0].endpoint = false;
  assert.throws(() => urim.RoutingPolicy.fromJSON(raw), { type: urim.ErrorCode.InvalidDefinition });
});

for (const version of ["1.13.0", "1.14.0", "1.16.0"]) {
  test(`Jev version ${version} binds only its own capability through planning and dispatch`, async () => {
    const { provider, endpoint } = JSON.parse(
      readFileSync(new URL("../../conformance/built-in-providers.json", import.meta.url), "utf8"),
    ).systemone;
    const definition = urim.defineDecision({
      contract: "versioned@1",
      input,
      questions,
      tiers: [{ provider, model: "jev" }],
    });
    const wire = "jev-" + version;
    const calls: string[] = [];
    const makeClient = (model: string) => {
      const capability = {
        ...profile(JEV),
        provider,
        endpoint,
        model,
      } as urim.CapabilityProfile;
      return new urim.UrimClient({
        routing: { targets: [{ tierId: `${provider}/jev@${version}`, capability }] },
        env: {},
        credentials: { [provider]: "fixture-only" },
        fetch: async (_url, init) => {
          calls.push(JSON.parse(String(init?.body)).model);
          return Response.json({
            model: wire,
            usage: { input_tokens: 1, output_tokens: 1 },
            answers: { flag: { type: "noul", noul: 0.9 } },
          });
        },
      });
    };

    const wrong = makeClient(version === "1.16.0" ? "jev-1.14.0" : "jev-1.16.0");
    const rejected = await wrong.decide(definition, {});
    assert.equal(rejected.error?.type, "invalid_definition");
    assert.equal(rejected.attempts.length, 0);

    const app = makeClient(wire);
    const plan = app.explain(definition, {});
    if (!plan.ok) assert.fail(plan.error.message);
    assert.deepEqual(calls, []);
    const result = await app.decide(definition, {});
    assert.ok(result.ok, result.error?.message);
    assert.deepEqual(calls, [wire]);
    assert.equal(result.envelope?.modelIdentity.requested, wire);
  });
}
