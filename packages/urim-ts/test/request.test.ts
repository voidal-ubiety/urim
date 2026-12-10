import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  compileRequestV2,
  defineDecisionV2,
  tier,
  decodeReplyV2,
  buildResultV2,
  readDecisionEnvelope,
} from "../src/index.ts";
import type { CapabilityProfile, RequestV2, SchemaAdapter } from "../src/index.ts";
import { JEV, OPENAI } from "./fixtures.ts";
const cases = JSON.parse(
  readFileSync(new URL("../../contracts/poc-1/cases.json", import.meta.url), "utf8"),
).cases;
const input: SchemaAdapter<unknown> = {
  parse: (value) => ({ ok: true, value }),
  toJSONSchema: () => ({ type: "object" }),
};
function setup(r: RequestV2) {
  const base = r.family === "systemone" ? JEV : OPENAI;
  const t = tier({
    provider: base.provider,
    model: r.model,
    version: base.version,
    camp: base.camp,
    questionTypes: base.questionTypes,
  });
  const def = defineDecisionV2({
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
for (const v of cases.filter((v: any) => v.expected.kind === "request"))
  test("compiler independent wire case: " + v.id, () => {
    const { t, def, options } = setup(v.request);
    const result = compileRequestV2(def, t.id, v.request.state, options);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.deepEqual(result.compiled.request, v.request);
    assert.deepEqual({ path: result.compiled.wire.path, body: result.compiled.wire.body }, v.expected.wire);
  });
test("unknown capability yields no dispatch artifact", () => {
  const v = cases.find((v: any) => v.id === "decisions_binary_request");
  const { t, def, options } = setup(v.request);
  const result = compileRequestV2(def, t.id, v.request.state, { ...options, capability: null });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.error.type, "invalid_definition");
    assert.equal(result.compiled, null);
  }
});
const seed = cases.find((v: any) => v.id === "decisions_binary_request");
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
    const r = compileRequestV2(def, t.id, seed.request.state, {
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
    apiVersion: "test-v2",
    featureHeaders: { "X-Feature-Mode": "enabled" },
  };
  const good = {
    ...options,
    capability: conditional,
    apiVersion: "test-v2",
    featureHeaders: { "x-feature-mode": "enabled" },
  };
  assert.equal(compileRequestV2(def, t.id, {}, options).ok, true);
  const yes = compileRequestV2(def, t.id, {}, good);
  assert.ok(yes.ok);
  assert.deepEqual(yes.compiled.wire.headers, { "x-feature-mode": "enabled" });
  assert.equal(yes.compiled.apiVersion, "test-v2");
  for (const patch of [
    { apiVersion: null },
    { featureHeaders: {} },
    { featureHeaders: { "x-feature-mode": "disabled" } },
    { featureHeaders: { "x-feature-mode": "enabled", extra: "1" } },
    { featureHeaders: { "x-feature-mode": "enabled", "X-Feature-Mode": "enabled" } },
    { featureHeaders: { authorization: "fake-secret" } },
  ])
    assert.equal(compileRequestV2(def, t.id, {}, { ...good, ...patch }).ok, false);
  const changed = compileRequestV2(
    def,
    t.id,
    {},
    { ...good, capability: { ...conditional, sources: ["https://example.invalid/review-2"] } },
  );
  assert.ok(changed.ok);
  assert.notEqual(changed.compiled.capability.digest, yes.compiled.capability.digest);
});
test("separate binary criteria survive one family and reject the other without rewriting", () => {
  const v = cases.find((v: any) => v.id === "systemone_custom_criteria");
  const r = { ...v.request, family: "decisions" } as RequestV2;
  const { t, def, options } = setup(r);
  const out = compileRequestV2(def, t.id, r.state, options);
  assert.equal(out.ok, false);
  if (!out.ok) {
    assert.equal(out.error.type, "invalid_definition");
    assert.match(out.error.message, /criteria/);
    assert.equal(out.compiled, null);
  }
});
test("numeric-looking ordinal order compiles and decodes/builds/reads without a legacy definition", () => {
  const v = cases.find((v: any) => v.id === "integer_order");
  const { t, def, options } = setup(v.request);
  const out = compileRequestV2(def, t.id, v.request.state, options);
  assert.ok(out.ok);
  assert.deepEqual(
    (out.compiled.request.questions[0] as any).levels.map((o: any) => o.id),
    ["10", "2", "1"],
  );
  const decoded = decodeReplyV2(out.compiled.request, t, {
    status: 200,
    headers: {},
    body: v.nativeReply.body,
    latencyMs: 1,
  });
  assert.deepEqual(decoded.projection, v.expected.projection);
  const result = buildResultV2({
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
    const result = compileRequestV2(def, t.id, value, options);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.error.type, "invalid_input");
  });
test("bounded state handles UTF-8 bytes, container depth and conservative value counting", () => {
  const { t, def, options } = setup(seed.request);
  const run = (state: unknown) => compileRequestV2(def, t.id, state, options).ok;
  let state: any = {};
  for (let i = 1; i < 32; i++) state = { child: state };
  assert.ok(run(state));
  assert.equal(run({ child: state }), false);
  assert.ok(run(Object.fromEntries(Array.from({ length: 4999 }, (_, i) => [String(i), 0]))));
  assert.equal(run(Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [String(i), 0]))), false);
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
  const def = defineDecisionV2({
    contract: "snapshot",
    tiers: [t],
    input,
    questions: original.questions,
  });
  const state = { text: "before" };
  const result = compileRequestV2(def, t.id, state, { ...options, capability: profile });
  assert.ok(result.ok);
  state.text = "after";
  (original.questions[0] as any).instructions = "changed";
  (profile as any).revision = "changed";
  assert.equal(result.compiled.request.state["text"], "before");
  assert.equal(result.compiled.request.questions[0]!.instructions, seed.request.questions[0].instructions);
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
        parse: () => ({ ok: false as const, issues: [{ path: "private", message: "private sentinel" }] }),
      },
    },
  ]) {
    const r = compileRequestV2(defineDecisionV2({ ...def, ...override }), t.id, "private sentinel", options);
    assert.equal(r.ok, false);
    if (!r.ok) {
      assert.equal(r.error.type, "invalid_input");
      assert.equal(JSON.stringify(r).includes("private sentinel"), false);
    }
  }
});
test("prototype-looking IDs remain own keys; unsupported tiers and malformed definitions fail", () => {
  const r = structuredClone(seed.request);
  r.family = "systemone";
  r.questions[0].id = "__proto__";
  const { t, def, options } = setup(r);
  const result = compileRequestV2(def, t.id, {}, options);
  assert.ok(result.ok);
  assert.ok(Object.hasOwn((result.compiled.wire.body as any).questions, "__proto__"));
  assert.equal(compileRequestV2(def, "missing", {}, options).ok, false);
  const badTier = { ...t, questionTypes: [] };
  const d = defineDecisionV2({ ...def, tiers: [badTier] });
  assert.equal(compileRequestV2(d, t.id, {}, options).ok, false);
  for (const questions of [
    [r.questions[0], r.questions[0]],
    [{ ...r.questions[0], extraFeature: true }],
    [{ ...r.questions[0], criteria: undefined }],
    [{ ...r.questions[0], id: false }],
  ])
    assert.throws(() => defineDecisionV2({ ...def, questions } as any), { type: "invalid_definition" });
});
test("lower model bounds and common option/question bounds both apply", () => {
  const v = cases.find((v: any) => v.id === "decisions_ordinal_request");
  const { t, def, profile, options } = setup(v.request);
  for (const maxOrdinalLevels of [null, 2])
    assert.equal(
      compileRequestV2(def, t.id, {}, { ...options, capability: { ...profile, maxOrdinalLevels } }).ok,
      false,
    );
  const base = { ...seed.request.questions[0], id: "flag" };
  const make = (questions: any[]) =>
    defineDecisionV2({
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
  const d = defineDecisionV2({
    ...def,
    prepare: (state) => {
      mutable.acceptance = "partial";
      mutable.captureRaw = true;
      return state;
    },
  });
  const r = compileRequestV2(d, t.id, {}, mutable);
  assert.ok(r.ok);
  assert.equal(r.compiled.request.acceptance, "strict");
  assert.equal(r.compiled.request.captureRaw, false);
  for (const patch of [{ acceptance: null }, { captureRaw: null }])
    assert.equal(compileRequestV2(def, t.id, {}, { ...options, ...patch } as any).ok, false);
});
test("native text length counts Unicode code points rather than UTF-16 units", () => {
  const request = structuredClone(seed.request);
  request.questions[0].id = "😀".repeat(524289);
  const { t, def, options } = setup(request);
  assert.ok(compileRequestV2(def, t.id, {}, options).ok);
});
