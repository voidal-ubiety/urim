import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  Choice,
  Noul,
  Score,
  compileRequest,
  defineResolvedDecision,
  tier,
  decodeDecisionReply,
  buildDecisionResult,
  readDecisionEnvelope,
} from "../src/index.ts";
import type { CapabilityProfile, DecisionRequest, SchemaAdapter } from "../src/index.ts";
import { nativeImageBinding } from "../src/descriptors.ts";
import { JEV, OPENAI } from "./fixtures.ts";
import { contractCase, corpus } from "./contract-cases.ts";
const input: SchemaAdapter<unknown> = {
  parse: (value) => ({ ok: true, value }),
  toJSONSchema: () => ({ type: "object" }),
};
function setup(r: DecisionRequest) {
  const base = r.family === "systemone" ? JEV : OPENAI;
  const t = tier({
    provider: base.provider,
    model: r.model,
    version: base.version,
    camp: base.camp,
    questionTypes: base.questionTypes,
  });
  const def = defineResolvedDecision({
    contract: "compiled@1.0.0",
    tiers: [t],
    input,
    questions: r.questions,
  });
  const profile: CapabilityProfile = {
    id: "synthetic",
    revision: "1",
    profile: "urim/poc-1",
    adapterRevision: "urim/request-1",
    provider: t.provider,
    family: r.family,
    model: r.model,
    endpoint: `https://example.invalid/v1/${r.family}`,
    apiVersion: null,
    featureHeaders: {},
    support: "supported",
    questionKinds: ["binary", "choice", "ordinal"],
    maxQuestions: 400,
    maxChoiceOptions: 255,
    maxOrdinalLevels: 10,
    sources: ["https://example.invalid/synthetic-contract"],
  };
  const options = {
    capability: profile,
    endpoint: profile.endpoint,
    acceptance: r.acceptance,
    captureRaw: r.captureRaw,
  };
  return {
    t,
    def,
    profile,
    options,
  };
}
for (const v of corpus.cases.filter((v) => v.expected.kind === "request"))
  test("compiler independent wire case: " + v.id, () => {
    assert.equal(v.expected.kind, "request");
    const { t, def, options } = setup(v.request);
    const result = compileRequest(def, t.id, v.request.state, options);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.deepEqual(result.compiled.request, v.request);
    assert.deepEqual(
      { path: result.compiled.wire.path, body: result.compiled.wire.body },
      v.expected.wire,
    );
  });
for (const family of ["systemone", "decisions"] as const) {
  test(`the same Choice, Noul and Score compile for ${family}`, () => {
    const options = [
      { id: "low", description: "Can wait" },
      { id: "high", description: "Urgent" },
    ];
    const questions = [
      Choice({
        id: "priority",
        instructions: "Which queue?",
        options,
      }),
      Noul({ id: "refund", instructions: "Requesting a refund?" }),
      Score({
        id: "impact",
        instructions: "Rate impact.",
        levels: options,
      }),
    ];
    const { t, def, options: config } = setup({
      ...contractCase(family + "_binary_request").request,
      questions,
    });
    const compiled = compileRequest(def, t.id, {}, config);
    assert.ok(compiled.ok);
    const wire = compiled.compiled.wire.body as { questions: Record<string, { type: string }> };
    assert.deepEqual(
      Object.values(wire.questions).map((q) => q.type),
      ["choice", family === "systemone" ? "noul" : "predicate", "score"],
    );
    assert.deepEqual(compiled.compiled.request.questions.map((q) => q.kind), ["choice", "binary", "ordinal"]);
  });
}

test("unknown capability yields no dispatch artifact", () => {
  const v = contractCase("decisions_binary_request");
  const { t, def, options } = setup(v.request);
  const result = compileRequest(def, t.id, v.request.state, { ...options, capability: null });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.error.type, "invalid_definition");
    assert.equal(result.compiled, null);
  }
});
const seed = contractCase("decisions_binary_request");
for (const [name, patch] of Object.entries({
  unknown: { support: "unknown" },
  unsupported: { support: "unsupported" },
  provider: { provider: "different" },
  family: { family: "systemone" },
  model: { model: "other-model" },
  endpoint: { endpoint: "https://other.invalid/v1/decisions" },
  version: { apiVersion: "version-2" },
  profile: { profile: "urim/poc-99" },
  adapter: { adapterRevision: "other" },
  primitive: { questionKinds: ["ordinal"] },
  unknownCount: { maxQuestions: null },
  lowerCount: { maxQuestions: 0 },
  coercedCount: { maxQuestions: "400" },
  duplicateKind: { questionKinds: ["binary", "binary"] },
  credentialURL: { endpoint: "https://secret@example.invalid/v1/decisions" },
  unknownFeature: { invented: true },
}))
  test("capability rejection has no wire artifact: " + name, () => {
    const { t, def, profile, options } = setup(seed.request);
    const r = compileRequest(def, t.id, seed.request.state, {
      ...options,
      capability: { ...profile, ...patch } as any,
    });
    assert.equal(r.ok, false);
    if (!r.ok) {
      assert.equal(r.compiled, null);
      assert.equal(r.error.type, "invalid_definition");
      assert.ok(r.error.issues?.[0]?.path.includes("flag"));
    }
  });
test("conditional scopes at identical provider/model/endpoint preserve and require headers/version", () => {
  const { t, def, profile, options } = setup(seed.request);
  const conditional = {
    ...profile,
    revision: "conditional",
    apiVersion: "test-preview",
    featureHeaders: { "X-Feature-Mode": "enabled" },
  };
  const good = {
    ...options,
    capability: conditional,
    apiVersion: "test-preview",
    featureHeaders: { "x-feature-mode": "enabled" },
  };
  assert.equal(compileRequest(def, t.id, {}, options).ok, true);
  const yes = compileRequest(def, t.id, {}, good);
  assert.ok(yes.ok);
  assert.deepEqual(yes.compiled.wire.headers, { "x-feature-mode": "enabled" });
  assert.equal(yes.compiled.apiVersion, "test-preview");
  for (const patch of [
    { apiVersion: null },
    { featureHeaders: {} },
    { featureHeaders: { "x-feature-mode": "disabled" } },
    { featureHeaders: { "x-feature-mode": "enabled", extra: "1" } },
    { featureHeaders: { "x-feature-mode": "enabled", "X-Feature-Mode": "enabled" } },
    { featureHeaders: { authorization: "fake-secret" } },
  ])
    assert.equal(compileRequest(def, t.id, {}, { ...good, ...patch }).ok, false);
  const changed = compileRequest(
    def,
    t.id,
    {},
    { ...good, capability: { ...conditional, sources: ["https://example.invalid/review-2"] } },
  );
  assert.ok(changed.ok);
  assert.notEqual(changed.compiled.capability.digest, yes.compiled.capability.digest);
});
test("separate binary criteria survive one family and reject the other without rewriting", () => {
  const v = contractCase("systemone_custom_criteria");
  const r: DecisionRequest = { ...v.request, family: "decisions" };
  const { t, def, options } = setup(r);
  const out = compileRequest(def, t.id, r.state, options);
  assert.equal(out.ok, false);
  if (!out.ok) {
    assert.equal(out.error.type, "invalid_definition");
    assert.match(out.error.message, /criteria/);
    assert.equal(out.compiled, null);
  }
});
test("numeric-looking ordinal order compiles and decodes/builds/reads without a legacy definition", () => {
  const v = contractCase("integer_order");
  const { t, def, options } = setup(v.request);
  const out = compileRequest(def, t.id, v.request.state, options);
  assert.ok(out.ok);
  const question = out.compiled.request.questions[0];
  assert.ok(question?.kind === "ordinal");
  assert.deepEqual(question.levels.map((level) => level.id), ["10", "2", "1"]);
  assert.ok(v.nativeReply);
  assert.equal(v.expected.kind, "result");
  const decoded = decodeDecisionReply(out.compiled.request, t, {
    status: 200,
    headers: {},
    body: v.nativeReply.body,
    latencyMs: 1,
  });
  assert.deepEqual(decoded.projection, v.expected.projection);
  const result = buildDecisionResult({
    def,
    tier: t,
    decoded,
    contractHash: "synthetic",
    cuts: {},
    attempts: [
      {
        tier: t.id,
        outcome: "ok",
        latencyMs: 1,
      },
    ],
    requestIds: {},
    at: "2026-11-15T00:00:00Z",
  });
  assert.ok(result.ok);
  assert.ok(readDecisionEnvelope(result.envelope).ok);
});
for (const value of [[], null, true, 1, { value: NaN }, { value: Infinity }, { value: 2 ** 53 }])
  test("invalid prepared JSON state rejects: " + String(value), () => {
    const { t, def, options } = setup(seed.request);
    const result = compileRequest(def, t.id, value, options);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.error.type, "invalid_input");
  });
test("bounded state handles UTF-8 bytes, container depth and conservative value counting", () => {
  const { t, def, options } = setup(seed.request);
  const run = (state: unknown) => compileRequest(def, t.id, state, options).ok;
  let state: any = {};
  for (let i = 1; i < 32; i++) state = { child: state };
  assert.ok(run(state));
  assert.equal(run({ child: state }), false);
  assert.ok(run(Object.fromEntries(Array.from({ length: 4999 }, (_, i) => [String(i), 0]))));
  assert.equal(
    run(Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [String(i), 0]))),
    false,
  );
  const overhead = Buffer.byteLength(JSON.stringify({ text: "" }));
  assert.ok(run({ text: "x".repeat(262144 - overhead) }));
  assert.equal(run({ text: "x".repeat(262145 - overhead) }), false);
  assert.equal(run({ text: "😀".repeat(65534) }), false);
  const cycle: any = {};
  cycle.self = cycle;
  assert.equal(run(cycle), false);
});
test("compiler snapshots caller data and does not freeze caller-owned input/profile/questions", () => {
  const original = structuredClone(seed.request);
  const { t, profile, options } = setup(original);
  const def = defineResolvedDecision({
    contract: "snapshot",
    tiers: [t],
    input,
    questions: original.questions,
  });
  const state = { text: "before" };
  const result = compileRequest(def, t.id, state, { ...options, capability: profile });
  assert.ok(result.ok);
  state.text = "after";
  (original.questions[0] as any).instructions = "changed";
  (profile as any).revision = "changed";
  assert.equal(result.compiled.request.state["text"], "before");
  assert.equal(
    result.compiled.request.questions[0]!.instructions,
    seed.request.questions[0]!.instructions,
  );
  assert.equal(result.compiled.capability.revision, "1");
  assert.equal(Object.isFrozen(state), false);
  assert.equal(Object.isFrozen(original.questions), false);
});
test("schema and prepare errors are typed without echoing exception or input text", () => {
  const { t, def, options } = setup(seed.request);
  for (const override of [
    {
      input: {
        ...input,
        parse: () => {
          throw Error("private sentinel");
        },
      },
    },
    {
      prepare: () => {
        throw Error("private sentinel");
      },
    },
    {
      input: {
        ...input,
        parse: () => ({
          ok: false as const,
          issues: [{ path: "private", message: "private sentinel" }],
        }),
      },
    },
  ]) {
    const r = compileRequest(
      defineResolvedDecision({ ...def, ...override }),
      t.id,
      "private sentinel",
      options,
    );
    assert.equal(r.ok, false);
    if (!r.ok) {
      assert.equal(r.error.type, "invalid_input");
      assert.equal(JSON.stringify(r).includes("private sentinel"), false);
    }
  }
});
test("prototype-looking IDs remain own keys; unsupported tiers and malformed definitions fail", () => {
  const r: DecisionRequest = {
    ...seed.request,
    family: "systemone",
    questions: [{ ...seed.request.questions[0]!, id: "__proto__" }],
  };
  const { t, def, options } = setup(r);
  const result = compileRequest(def, t.id, {}, options);
  assert.ok(result.ok);
  assert.ok(Object.hasOwn((result.compiled.wire.body as any).questions, "__proto__"));
  assert.equal(compileRequest(def, "missing", {}, options).ok, false);
  const badTier = { ...t, questionTypes: [] };
  const d = defineResolvedDecision({ ...def, tiers: [badTier] });
  assert.equal(compileRequest(d, t.id, {}, options).ok, false);
  for (const questions of [
    [r.questions[0], r.questions[0]],
    [{ ...r.questions[0], extraFeature: true }],
    [{ ...r.questions[0], criteria: undefined }],
    [{ ...r.questions[0], id: false }],
  ])
    assert.throws(() => defineResolvedDecision({ ...def, questions } as any), {
      type: "invalid_definition",
    });
});
test("lower model bounds and common option/question bounds both apply", () => {
  const v = contractCase("decisions_ordinal_request");
  const { t, def, profile, options } = setup(v.request);
  for (const maxOrdinalLevels of [null, 2])
    assert.equal(
      compileRequest(def, t.id, {}, { ...options, capability: { ...profile, maxOrdinalLevels } })
        .ok,
      false,
    );
  const base = { ...seed.request.questions[0], id: "flag" };
  const make = (questions: any[]) =>
    defineResolvedDecision({
      contract: "bounds",
      tiers: [t],
      input,
      questions,
    });
  assert.equal(
    make(Array.from({ length: 400 }, (_, i) => ({ ...base, id: String(i) }))).questions.length,
    400,
  );
  assert.throws(() => make(Array.from({ length: 401 }, (_, i) => ({ ...base, id: String(i) }))), {
    type: "invalid_definition",
  });
  for (const [kind, n, valid] of [
    ["choice", 255, true],
    ["choice", 256, false],
    ["ordinal", 10, true],
    ["ordinal", 11, false],
    ["ordinal", 1, false],
  ] as const) {
    const q = {
      id: "q",
      kind,
      instructions: "q",
      [kind === "choice" ? "options" : "levels"]: Array.from({ length: n }, (_, i) => ({
        id: String(i),
        description: "d",
      })),
    };
    if (valid) assert.equal(make([q]).questions.length, 1);
    else assert.throws(() => make([q]), { type: "invalid_definition" });
  }
});
test("acceptance/raw selection is snapshotted before callbacks and rejects null coercion", () => {
  const { t, def, options } = setup(seed.request);
  const mutable = {
    ...options,
    acceptance: "strict" as "strict" | "partial",
    captureRaw: false,
  };
  const d = defineResolvedDecision({
    ...def,
    prepare: (state) => {
      mutable.acceptance = "partial";
      mutable.captureRaw = true;
      return state;
    },
  });
  const r = compileRequest(d, t.id, {}, mutable);
  assert.ok(r.ok);
  assert.equal(r.compiled.request.acceptance, "strict");
  assert.equal(r.compiled.request.captureRaw, false);
  for (const patch of [{ acceptance: null }, { captureRaw: null }])
    assert.equal(compileRequest(def, t.id, {}, { ...options, ...patch } as any).ok, false);
});
test("native text length counts Unicode code points rather than UTF-16 units", () => {
  const request = {
    ...seed.request,
    questions: [{ ...seed.request.questions[0]!, id: "😀".repeat(524289) }],
  };
  const { t, def, options } = setup(request);
  assert.ok(compileRequest(def, t.id, {}, options).ok);
});

test("an explicitly bound PNG is a native OpenAI image alongside the remaining state", () => {
  const { t, def, options } = setup({ ...seed.request, model: OPENAI.model });
  const visual = defineResolvedDecision({ ...def, imageField: "photo" });
  const photo = "data:image/png;base64,iVBORw0KGgo=";
  const result = compileRequest(
    visual,
    t.id,
    {
      text: "Inspect",
      count: 3,
      photo,
    },
    options,
  );
  assert.ok(result.ok);
  const body = result.compiled.wire.body as { input: { content: unknown[] }[] };
  assert.deepEqual(body.input[0]!.content, [
    { type: "input_text", text: '{"count":3,"text":"Inspect"}' },
    { type: "input_image", image_url: photo },
  ]);
  for (const bad of [null, "", "https://example.invalid/image", "data:image/png;base64,!"]) {
    const rejected = compileRequest(visual, t.id, { photo: bad }, options);
    assert.equal(rejected.error?.type, "invalid_input");
  }
});

for (const [format, photo] of Object.entries({
  png: "data:image/png;base64,iVBORw0KGgo=",
  jpeg: "data:image/jpeg;base64,/9j/4AD/2Q==",
})) {
  test(`stock client sends native ${format} for both decision shapes`, async () => {
    const { UrimClient, defineDecision, defineDecisionFlow, FlowBranch } =
      await import("../src/index.ts");
    const { t, profile } = setup({ ...seed.request, model: OPENAI.model });
    const routing = {
      targets: [
        {
          tierId: t.id,
          endpoint: profile.endpoint,
          capability: profile,
        },
      ],
    };
    const transport: RequestInit[] = [];
    const client = new UrimClient({
      routing,
      credentials: { openai: "fixture" },
      fetch: async (_, init) => {
        transport.push(init!);
        return new Response(
          JSON.stringify({
            model: t.model,
            usage: { input_tokens: 3, output_tokens: 1 },
            answers: [
              {
                name: "color",
                type: "choice",
                choice: "red",
                confidence: 1,
                probabilities: [
                  { value: "red", probability: 1 },
                  { value: "blue", probability: 0 },
                ],
              },
            ],
          }),
          { headers: { "content-type": "application/json" } },
        );
      },
    });
    const question = {
      id: "color",
      kind: "choice",
      instructions: "Which color?",
      options: [
        { id: "red", description: "Red" },
        { id: "blue", description: "Blue" },
      ],
    } as const;
    const spec = {
      contract: "demo.color",
      tiers: [t],
      input,
      imageField: "photo",
    };
    const ordinary = defineDecision({ ...spec, questions: [question] });
    const flow = defineDecisionFlow({
      ...spec,
      start: new FlowBranch({ question, cases: { red: "hold", blue: "pass" } }),
    });
    const answer = await client.decide(ordinary, { photo });
    assert.ok(answer.ok, JSON.stringify(answer.error));
    const result = await client.decide(flow, { photo });
    assert.ok(result.ok);
    assert.equal(result.disposition, "hold");
    assert.equal(transport.length, 2);
    for (const init of transport) {
      assert.deepEqual(JSON.parse(String(init.body)).input[0].content[1], {
        type: "input_image",
        image_url: photo,
      });
    }
    const missing = await client.decide(ordinary, {});
    assert.equal(missing.error?.type, "invalid_input");
    for (const invalid of [
      "data:image/png;base64,/9j/4AD/2Q==",
      "data:image/jpeg;base64,iVBORw0KGgo=",
      "data:image/jpeg;base64,!",
    ]) {
      assert.equal((await client.decide(flow, { photo: invalid })).error?.type, "invalid_input");
    }
    assert.equal(transport.length, 2);
  });
}

test("Liquid image support is scoped to exact provider and model pairs", () => {
  const { catalog, unsupportedImages } = JSON.parse(
    readFileSync(new URL("../../conformance/model-lifecycle.json", import.meta.url), "utf8"),
  );
  for (const model of catalog.liquid) {
    assert.equal(nativeImageBinding("liquid", model), "images", model);
    assert.equal(nativeImageBinding("other", model), null, model);
  }
  for (const model of unsupportedImages) assert.equal(nativeImageBinding("liquid", model), null, model);
});

for (const [model, version, wire] of [
  ["jev-preview", "1", "jev-preview"],
  ["jev-1.14.0", "1", "jev-1.14.0"],
  ["jev-1.16.0", "1", "jev-1.16.0"],
  ["jev", "1.16.0", "jev-1.16.0"],
] as const) {
  test(`${model}@${version} image compilation requires the reviewed feature header on both scopes`, () => {
    const { provider } = JSON.parse(
      readFileSync(new URL("../../conformance/built-in-providers.json", import.meta.url), "utf8"),
    ).systemone;
    const { profile, def } = setup({
      ...seed.request,
      family: "systemone",
      model: wire,
    });
    const t = tier({
      provider,
      model,
      version,
      camp: "systemone",
      questionTypes: ["noul"],
    });
    const visual = defineResolvedDecision({
      ...def,
      tiers: [t],
      imageField: "photo",
    });
    const name = provider + "-danger-zone-images";
    const enabled = { [name]: "true" };
    const disabled = { [name]: "false" };
    function compile(featureHeaders: Record<string, string>, reviewed: Record<string, string>) {
      return compileRequest(
        visual,
        t.id,
        { photo: "data:image/png;base64,iVBORw0KGgo=" },
        {
          endpoint: profile.endpoint,
          featureHeaders,
          capability: {
            ...profile,
            provider,
            featureHeaders: reviewed,
          },
        },
      );
    }
    for (const [target, reviewed] of [
      [{}, {}],
      [enabled, {}],
      [{}, enabled],
      [disabled, disabled],
    ] as const) {
      assert.equal(compile(target, reviewed).error?.type, "invalid_definition");
    }
    const compiled = compile(enabled, enabled);
    assert.ok(compiled.ok);
    assert.equal(compiled.compiled.request.model, wire);
    assert.deepEqual(compiled.compiled.wire.headers, enabled);
  });
}

test("public compilation revalidates a changed definition before parsing input", () => {
  const { t, def, options } = setup(seed.request);
  let parses = 0;
  const changed = {
    ...def,
    input: {
      ...input,
      parse(value: unknown) {
        parses++;
        return { ok: true as const, value };
      },
    },
    questions: [def.questions[0]!, def.questions[0]!],
  };

  const result = compileRequest(changed, t.id, {}, options);
  assert.ok(!result.ok);
  assert.equal(result.error.type, "invalid_definition");
  assert.equal(parses, 0);
});

test("Fastino hosted GLiDE checks the actual route and question before dispatch", () => {
  const provider = "fastino";
  const model = "fastino/GLiDE";
  const endpoint = "https://api.fastino.ai/v1/systemone";
  function compile(url: string, selector = model, kind = "choice", headers = {}) {
    const { def, profile } = setup(contractCase(`systemone_${kind}_request`).request);
    const target = tier({
      provider,
      model: selector,
      version: "fixture",
      camp: "systemone",
      questionTypes: ["choice", "noul", "score"],
    });
    const definition = defineResolvedDecision({ ...def, tiers: [target] });
    return compileRequest(definition, target.id, { text: "A ticket" }, {
      endpoint: url,
      featureHeaders: headers,
      capability: {
        ...profile,
        provider,
        model: selector,
        endpoint: url,
        featureHeaders: headers,
      },
    });
  }
  assert.ok(compile(endpoint).ok);
  for (const result of [
    compile("https://example.invalid/v1/systemone"),
    compile("http://api.fastino.ai/v1/systemone"),
    compile(endpoint + "/other"),
    compile(endpoint, "fastino/custom"),
    compile(endpoint, model, "binary"),
    compile(endpoint, model, "ordinal"),
    compile(endpoint, model, "choice", { "x-feature": "unreviewed" }),
  ]) {
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.error.type, "invalid_definition");
  }
});

test("Guardian sends inline data URLs in state only on the direct endpoint", () => {
  const { photos, catalog } = JSON.parse(
    readFileSync(new URL("../../conformance/model-lifecycle.json", import.meta.url), "utf8"),
  );
  const provider = "perplexity";
  const endpoint = "https://api.perplexity.ai/v1/decisions";
  const { def, profile } = setup(contractCase("systemone_choice_request").request);
  function compile(model: string, photo: string, url = endpoint) {
    const target = tier({
      provider,
      model,
      version: "1",
      camp: "systemone",
      questionTypes: ["choice"],
    });
    const visual = defineResolvedDecision({
      ...def,
      tiers: [target],
      imageField: "photo",
    });
    return compileRequest(visual, target.id, { text: "Review", photo }, {
      endpoint: url,
      capability: {
        ...profile,
        provider,
        model,
        endpoint: url,
      },
    });
  }

  for (const model of catalog.perplexity.filter((id: string) => id.includes("guardian"))) {
    for (const photo of [photos.png, photos.jpeg]) {
      const result = compile(model, photo);
      assert.ok(result.ok);
      const body = result.compiled.wire.body as Record<string, unknown>;
      assert.equal(body.model, model);
      assert.deepEqual(body.state, { text: "Review", photo: { type: "image_url", image_url: { url: photo } } });
    }
    assert.equal(compile(model, photos.png.replace("png", "jpeg")).error?.type, "invalid_input");
    assert.equal(compile(model, photos.png, "https://example.invalid").error?.type, "invalid_definition");
    assert.equal(nativeImageBinding("other", model), null);
  }
  assert.equal(compile("guardian-unreviewed", photos.png).error?.type, "invalid_definition");
});
