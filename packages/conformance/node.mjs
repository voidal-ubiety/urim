// The same assertions run against source and resolved installed public exports. No network calls.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const u = await import(
  process.env.URIM_CONFORMANCE_ENTRY
    ? pathToFileURL(process.env.URIM_CONFORMANCE_ENTRY)
    : new URL("../urim-ts/src/index.ts", import.meta.url)
);
const a = await import(
  process.env.URIM_CONFORMANCE_ADAPTERS
    ? pathToFileURL(process.env.URIM_CONFORMANCE_ADAPTERS)
    : new URL("../urim-ts/src/adapters/index.ts", import.meta.url)
);
const read = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const cases = read("../contracts/poc-1/cases.json").cases,
  wireCases = read("./wire-cases.json");
const clientErrors = read("./client-errors.json").cases;
const providerControls = read("./built-in-providers.json");
const liquid = read("./liquid-d12.json");
const perplexity = read("./perplexity-decider.json");
const sagemaker = read("./sagemaker-decider.json");
const gemini = read("./gemini-decisions.json");
const clef = read("./cloudflare-clef.json");
const foundry = read("./microsoft-foundry.json");
const observations = [],
  sdkIdentities = [];
const endpoint = (family) => "https://example.invalid/v1/" + family;
const provider = (family) => (family === "systemone" ? "fake-systemone" : "openai");
const fake = {
  provider: "fake-systemone",
  camp: "systemone",
  url: endpoint("systemone"),
  auth: [
    {
      header: "authorization",
      scheme: "Bearer",
      env: "FAKE_SYSTEMONE_API_KEY",
    },
  ],
  errors: u.GENERIC_ERRORS,
  modelNaming: "registry",
  models: {},
  servedModelHeader: null,
  requestIdHeader: "x-request-id",
  sources: [],
};
function setup(request, sentinel = false) {
  const d = { ...fake, ...(sentinel ? { confidenceUnavailableSentinel: true } : {}) };
  u.DESCRIPTORS[d.provider] = d;
  const tier = u.tier({
    provider: provider(request.family),
    model: request.model,
    version: "1.0.0",
    camp: request.family,
    questionTypes: ["noul", "choice", "score"],
  });
  const definition = u.defineResolvedDecision({
    contract: "conformance@1.0.0",
    tiers: [tier],
    input: { parse: (value) => ({ ok: true, value }), toJSONSchema: () => ({ type: "object" }) },
    questions: request.questions,
  });
  const capability = {
    id: "synthetic",
    revision: "1",
    profile: "urim/poc-1",
    adapterRevision: "urim/request-1",
    provider: tier.provider,
    family: request.family,
    model: request.model,
    endpoint: endpoint(request.family),
    apiVersion: "synthetic-v1",
    featureHeaders: { "x-synthetic-feature": "enabled" },
    support: "supported",
    questionKinds: ["binary", "choice", "ordinal"],
    maxQuestions: 400,
    maxChoiceOptions: 255,
    maxOrdinalLevels: 10,
    sources: ["https://example.invalid/synthetic-contract"],
  };
  const policy = {
    targets: [
      {
        tierId: tier.id,
        capability,
        endpoint: capability.endpoint,
        apiVersion: capability.apiVersion,
        featureHeaders: capability.featureHeaders,
      },
    ],
    on: [],
    acceptance: request.acceptance,
    captureRaw: request.captureRaw,
  };
  return {
    definition,
    policy,
    adapter: request.family === "systemone" ? a.httpAdapter(d) : a.openaiDecisions(),
    tier,
  };
}
const projected = (r) =>
  r.envelope === null
    ? null
    : {
        acceptance: r.envelope.acceptance,
        outcomes: r.envelope.outcomes,
        modelIdentity: r.envelope.modelIdentity,
        usage: { inputTokens: r.envelope.usage.inputTokens, outputTokens: r.envelope.usage.outputTokens },
      };
async function execute(request, fetch, sentinel = false, patch = () => {}, extra = {}) {
  const s = setup(request, sentinel);
  patch(s);
  const { callOptions = {}, ...clientExtra } = extra;
  const deps = {
    adapters: [s.adapter],
    fetch,
    env: { FAKE_SYSTEMONE_API_KEY: "synthetic", OPENAI_API_KEY: "synthetic" },
    now: () => 0,
    hookIds: {
      input: "conformance/input-1",
      clock: "conformance/clock-1",
      transport: "conformance/transport-1",
    },
    ...clientExtra,
  };
  const emitted = u.createPolicyClient(deps).emit(s.definition, s.policy),
    lock = u.createExecutionLock(emitted);
  sdkIdentities.push({
    hash: emitted.hash,
    behaviors: emitted.document.behaviors,
    pins: emitted.document.pins,
  });
  const client = u.createPolicyClient({
    ...deps,
    mode: "prod",
    registrations: [
      {
        definition: s.definition,
        policy: s.policy,
        lock,
      },
    ],
  });
  return client.decide(s.definition, request.state, s.policy, callOptions);
}
for (const v of cases) {
  let calls = 0,
    body,
    path;
  try {
    const r = await execute(
      v.request,
      async (url, init) => {
        calls++;
        body = JSON.parse(init.body);
        path = new URL(url).pathname;
        assert.equal(init.headers["x-synthetic-feature"], "enabled");
        assert.equal(init.redirect, "error");
        return new Response(v.nativeReply?.bodyText ?? JSON.stringify(v.nativeReply?.body ?? {}), {
          status: v.nativeReply?.status ?? 200,
          headers: { "content-type": "application/json", "x-request-id": "synthetic-rid" },
        });
      },
      v.id === "conditional_unavailable",
      (s) => {
        s.policy.targets[0].quality = (v.policyRejectedIds ?? []).map((id) => ({
          questionId: id,
          metric:
            v.request.questions.find((q) => q.id === id).kind === "binary"
              ? "binary_margin_v1"
              : "native_confidence",
          cutoff: 1,
        }));
      },
    );
    if (v.expected.kind === "request") {
      assert.equal(calls, 1, v.id);
      assert.deepEqual({ path, body }, v.expected.wire, v.id);
    } else if (v.expected.kind === "error") {
      assert.equal(r.ok, false, v.id);
      assert.equal(r.error.type, clientErrors[v.id]?.type ?? v.expected.type, v.id);
      if (["invalid_definition", "invalid_input"].includes(r.error.type)) assert.equal(calls, 0);
    } else {
      assert.deepEqual(projected(r), v.expected.projection, v.id);
      assert.equal(r.ok, v.expected.projection.acceptance.status !== "rejected", v.id);
      assert.ok(u.readDecisionEnvelope(r.envelope).ok, v.id);
      assert.equal(Object.hasOwn(r.envelope, "raw"), v.request.captureRaw, v.id);
      if (v.request.captureRaw) assert.deepEqual(r.envelope.raw, v.nativeReply.body, v.id);
    }
    observations.push({
      id: v.id,
      calls,
      projection: projected(r),
      error: r.error?.type ?? null,
    });
  } catch (error) {
    if (
      v.expected.kind !== "error" ||
      v.expected.type !== "invalid_definition" ||
      !(error instanceof u.UrimError)
    )
      throw error;
    assert.equal(error.type, "invalid_definition", v.id);
    assert.equal(calls, 0, v.id);
    observations.push({
      id: v.id,
      calls,
      projection: null,
      error: error.type,
    });
  }
}
async function choiceOrder(builtIn = false) {
  for (const v of wireCases.choiceOrder)
    for (const family of ["systemone", "decisions"]) {
      const request = structuredClone(cases.find((c) => c.id === family + "_choice_request").request);
      request.questions[0].options = structuredClone(v.options);
      const original = structuredClone(request);
      const answer = {
        type: "choice",
        choice: v.selected,
        confidence: 0.7,
      };
      let sent;
      const fetch = async (_url, init) => {
        sent = init.body;
        const answers =
          family === "systemone"
            ? {
                route: {
                  ...answer,
                  probabilities: Object.fromEntries(v.probabilities.map((p) => [p.value, p.probability])),
                },
              }
            : [
                {
                  ...answer,
                  name: "route",
                  probabilities: v.probabilities,
                },
              ];
        const model = builtIn ? providerControls[family].reportedModel : request.model;
        return Response.json({
          model,
          answers,
          usage: { input_tokens: 1, output_tokens: 0 },
        });
      };
      const result = builtIn ? await executeBuiltIn(request, fetch) : await execute(request, fetch);
      if (family === "systemone") {
        // Parsing the object in JS would reorder the very keys we want to observe.
        assert.ok(sent.includes('"criteria":' + v.criteriaBytes), sent);
      } else {
        const choices = JSON.parse(sent).questions[0].choices;
        assert.deepEqual(
          choices,
          v.options.map((o) => ({ value: o.id, description: o.description })),
        );
      }
      assert.deepEqual(request, original);
      assert.equal(result.ok, true);
      assert.equal(result.attempts.length, 1);
      const { selectedOptionId, distribution } = result.envelope.outcomes[0].answer;
      assert.equal(selectedOptionId, v.selected);
      assert.deepEqual(
        distribution,
        v.options.map((o) => ({
          optionId: o.id,
          probability: v.probabilities.find((p) => p.value === o.id).probability,
        })),
      );
      observations.push({
        id: (builtIn ? "built-in/" : "") + "choice-order/" + family + "/" + v.id,
        sentOptionIds: v.options.map((o) => o.id),
        selectedOptionId,
        distribution,
      });
    }
}
await choiceOrder();
function wireBody(id, family) {
  const answer =
    family === "systemone"
      ? { flag: { type: "noul", noul: 0.9 } }
      : [
          {
            name: "flag",
            type: "predicate",
            probability: 0.9,
          },
        ];
  let value = {
      model: "fixture-model",
      usage: { input_tokens: 1, output_tokens: 0 },
      answers: answer,
    },
    media = "application/json",
    headers = {};
  if (id === "string_syntax") value.extra = 'quoted " { } , : \\ still a string';
  if (id === "sibling_names") value.extra = [{ flag: 1 }, { flag: 2 }];
  if (id === "utf8_split") value.extra = "é".repeat(32769);
  if (id === "utf8_over_limit") value.extra = "é".repeat(wireCases.maxBytes / 2);
  if (id === "depth_limit" || id === "too_deep") {
    let v = 0;
    for (let n = 0; n < (id === "depth_limit" ? 63 : 64); n++) v = [v];
    value.extra = v;
  }
  let text = JSON.stringify(value);
  if (id === "suffix") media = "application/problem+json";
  if (id === "charset") media = "Application/JSON; charset=utf-8";
  if (id === "missing_media") media = null;
  if (id === "wrong_media" || id === "error_html") media = "text/html";
  if (id === "malformed") text = "{";
  if (id === "duplicate_root") text = '{"model":"ignored",' + text.slice(1);
  if (id === "duplicate_escaped") text = text.slice(0, -1) + ',"extra":{"flag":1,"fl\\u0061g":2}}';
  if (id === "invalid_utf8") text = text.slice(0, -1) + ',"extra":"X"}';
  let bytes = new TextEncoder().encode(text);
  if (id === "invalid_utf8") bytes[bytes.length - 3] = 255;
  if (["exact_limit", "over_limit", "small_length_large_body", "error_large"].includes(id)) {
    const length = wireCases.maxBytes + (id === "exact_limit" ? 0 : 1),
      padded = new Uint8Array(length).fill(32);
    padded.set(bytes);
    bytes = padded;
  }
  if (id === "small_length_large_body") headers["content-length"] = "1";
  if (id === "large_length_small_body") headers["content-length"] = "999999999";
  if (media !== null) headers["content-type"] = media;
  headers["x-request-id"] = "wire-rid";
  headers["retry-after"] = "2";
  return { bytes, headers };
}
for (const family of ["systemone", "decisions"])
  for (const v of wireCases.cases) {
    if (process.env.URIM_CONFORMANCE_WIRE_FILTER && v.id !== process.env.URIM_CONFORMANCE_WIRE_FILTER)
      continue;
    const request = structuredClone(
      cases.find(
        (c) => c.id === (family === "systemone" ? "systemone_binary_request" : "decisions_binary_request"),
      ).request,
    );
    let closed = false,
      pulls = 0,
      calls = 0;
    const controller = new AbortController(),
      payload = wireBody(v.id, family);
    const r = await execute(
      request,
      async () => {
        calls++;
        let offset = 0;
        return new Response(
          new ReadableStream(
            {
              pull(c) {
                pulls++;
                if (pulls === 1 && v.id === "empty_chunks") {
                  c.enqueue(new Uint8Array(0));
                  return;
                }
                if (pulls === 2 && ["transfer_failure", "cancel_transfer"].includes(v.id)) {
                  if (v.id === "cancel_transfer") controller.abort();
                  closed = true;
                  c.error(
                    new TypeError("synthetic transfer", {
                      cause: Object.assign(new Error("synthetic"), { code: "ECONNRESET" }),
                    }),
                  );
                  return;
                }
                if (offset >= payload.bytes.length) {
                  closed = true;
                  c.close();
                  return;
                }
                const n = ["transfer_failure", "cancel_transfer", "tiny_chunks"].includes(v.id) ? 1 : 65536;
                c.enqueue(payload.bytes.slice(offset, offset + n));
                offset += n;
              },
              cancel() {
                closed = true;
              },
            },
            { highWaterMark: 0 },
          ),
          { status: v.status ?? 200, headers: payload.headers },
        );
      },
      false,
      () => {},
      { callOptions: { signal: controller.signal } },
    );
    const wanted = v.error ?? "nonconformant_response";
    if (v.accepted) assert.equal(r.ok, true, v.id + "/" + family);
    else {
      assert.equal(r.ok, false, v.id + "/" + family);
      assert.equal(r.error.type, wanted, v.id + "/" + family);
    }
    assert.equal(calls, 1);
    assert.ok(closed, v.id);
    if (v.id.includes("limit") || v.id === "error_large") assert.ok(pulls <= 66, v.id);
    if (v.status) assert.equal(r.error.requestId, "wire-rid", v.id);
    observations.push({
      id: "wire/" + family + "/" + v.id,
      ok: r.ok,
      error: r.error?.type ?? null,
      calls,
    });
  }
for (const v of read("./chains.json").cases) {
  const primary = setup(cases.find((c) => c.id === "decisions_binary_request").request),
    secondary = setup(cases.find((c) => c.id === "systemone_binary_request").request);
  let clock = 0,
    calls = 0;
  const definition = u.defineResolvedDecision({
    ...primary.definition,
    tiers: [primary.tier, secondary.tier],
    ...(v.prepareClock === undefined
      ? {}
      : {
          prepare: (value) => {
            clock = v.prepareClock;
            return value;
          },
        }),
  });
  const policy = {
    targets: [primary.policy.targets[0], secondary.policy.targets[0]].map((t) => ({
      ...t,
      quality: [
        {
          questionId: "flag",
          metric: "binary_margin_v1",
          cutoff: 0.7,
        },
      ],
    })),
    on: v.on,
  };
  if (v.attemptDeadline) policy.targets[0].timeoutMs = v.attemptDeadline;
  if (v.skipUnsupported) {
    policy.targets[0].capability = { ...policy.targets[0].capability, support: "unsupported" };
    policy.skipUnsupported = true;
  }
  if (v.cost)
    policy.cost = {
      mode: v.cost.mode,
      maxCost: v.cost.limit,
      currency: "USD",
      prices: {
        id: "synthetic",
        asOf: "2026-11-16",
        url: "https://example.invalid/prices",
        entries: Object.fromEntries(
          definition.tiers.flatMap((t, i) =>
            v.cost.rows[i] === null ? [] : [[t.id, { perCall: v.cost.rows[i], currency: "USD" }]],
          ),
        ),
      },
    };
  const fetch = async (_url, init) => {
    const request = JSON.parse(init.body),
      kind = calls++ === 0 ? (v.skipUnsupported ? "high" : v.primary) : (v.secondary ?? "high");
    if (kind === "network")
      throw new TypeError("synthetic", {
        cause: Object.assign(new Error("synthetic"), { code: "ECONNRESET" }),
      });
    if (kind === "internal") throw new Error("synthetic programming failure");
    if (kind === "hang") return new Promise(() => {});
    const status =
      {
        rate: 429,
        quota: 429,
        timeout: 408,
        auth: 401,
        request: 400,
      }[kind] ?? 200;
    const p = kind === "low" ? 0.6 : 0.9;
    const body =
      status !== 200
        ? { error: { code: kind === "quota" ? "organization_spend_limit_exceeded" : "synthetic" } }
        : {
            model: request.model,
            usage: { input_tokens: 1, output_tokens: 0 },
            answers: Array.isArray(request.questions)
              ? [
                  {
                    name: "flag",
                    type: "predicate",
                    probability: p,
                  },
                ]
              : { flag: { type: "noul", noul: p } },
          };
    return new Response(kind === "malformed" ? "{" : JSON.stringify(body), {
      status,
      headers: {
        "content-type": "application/json",
        "x-request-id": "chain-rid",
        "retry-after": "2",
      },
    });
  };
  const deps = {
    adapters: [primary.adapter, secondary.adapter],
    fetch,
    env: { FAKE_SYSTEMONE_API_KEY: "synthetic", OPENAI_API_KEY: "synthetic" },
    now: () => clock,
    hookIds: {
      input: "conformance/input-1",
      clock: "conformance/clock-1",
      transport: "conformance/transport-1",
      ...(v.prepareClock === undefined ? {} : { prepare: "conformance/prep-1" }),
    },
    ...(v.defaultDeadline === undefined ? {} : { deadlineMs: v.defaultDeadline }),
  };
  const emitted = u.createPolicyClient(deps).emit(definition, policy),
    lock = u.createExecutionLock(emitted);
  sdkIdentities.push({
    hash: emitted.hash,
    behaviors: emitted.document.behaviors,
    pins: emitted.document.pins,
  });
  const client = u.createPolicyClient({
    ...deps,
    mode: v.dev ? "dev" : "prod",
    registrations: [
      {
        definition,
        policy,
        lock,
      },
    ],
  });
  const controller = new AbortController();
  if (v.cancel) controller.abort();
  // A lock registered from persisted strings also covers a caller using named reasons.
  const callPolicy = { ...policy, ...(v.mutatePolicy ? { captureRaw: true } : {}) };
  if (v.id === "network_fallback" || v.id === "auth_stop") {
    callPolicy.on = [u.FailureReason.ProviderUnavailable];
  }
  const options = {
    signal: controller.signal,
    ...(Object.hasOwn(v, "callDeadline") ? { deadlineMs: v.callDeadline } : {}),
  };
  const plan = client.explain(definition, {}, callPolicy, options);
  assert.equal(calls, 0, "explain must be hypothetical");
  clock = 0;
  const r = await client.decide(definition, {}, callPolicy, options);
  const actual = {
    calls,
    outcomes: r.attempts.map((x) => x.outcome),
    error: r.error?.type ?? null,
  };
  if (v.cost) {
    actual.reserved = r.attempts.at(-1)?.cost?.reservedAfter;
    actual.unknown = r.attempts.at(-1)?.cost?.unknownAfter;
  }
  assert.deepEqual(actual, v.expected, v.id);
  assert.equal(r.ok, v.expected.error === null, v.id);
  if (v.id === "preparation_expiry") assert.ok(r.attempts.every((x) => x.timing.dispatchStarted === false));
  observations.push({ id: "chain/" + v.id, ...actual });
}
for (const enabled of [false, true]) {
  const v = cases.find((c) => c.id === "conditional_unavailable");
  const r = await execute(
    v.request,
    async () => Response.json(v.nativeReply.body),
    enabled,
    (s) => {
      if (enabled)
        s.policy.targets[0].quality = [
          {
            questionId: "level",
            metric: "native_confidence",
            cutoff: 0,
          },
        ];
    },
  );
  assert.equal(r.ok, false);
  assert.equal(r.error.type, enabled ? "acceptance_failed" : "nonconformant_response");
  if (enabled) {
    assert.equal(r.envelope.outcomes[0].status, "abstained");
    assert.equal(r.envelope.outcomes[0].answer.confidence.value, null);
  }
  observations.push({ id: "sentinel/" + enabled, error: r.error.type });
}
const legacy = await a.httpAdapter(fake).send(
  {
    tierId: "synthetic",
    camp: "systemone",
    path: "/v1/systemone",
    url: endpoint("systemone"),
    body: {},
  },
  {
    credential: "synthetic",
    signal: new AbortController().signal,
    fetch: async () => new Response('{"key":1,"key":2}', { headers: { "content-type": "text/plain" } }),
  },
);
assert.deepEqual(legacy.body, { key: 2 }, "V1 body reading remains permissive");
observations.push({ id: "legacy/permissive", body: legacy.body });
for (const v of read("./chains.json").validationOrigins) {
  const targets = ["decisions", "systemone"].map((family) =>
    setup(cases.find((c) => c.id === family + "_binary_request").request),
  );
  const question = {
    ...targets[0].definition.questions[0],
    id: v.question,
    criteria: v.separateCriteria ? { yes: "Urgent", no: "Routine" } : null,
  };
  const definition = u.defineResolvedDecision({
    ...targets[0].definition,
    tiers: targets.map((t) => t.tier),
    questions: [question],
    ...(Object.hasOwn(v, "prepared") ? { prepare: () => v.prepared } : {}),
  });
  const policy = { targets: targets.map((t) => t.policy.targets[0]), skipUnsupported: v.skip };
  const sent = [];
  const fetch = async (url, init) => {
    const family = new URL(url).pathname.split("/").pop();
    sent.push(family);
    const answers =
      family === "decisions"
        ? [
            {
              name: question.id,
              type: "predicate",
              probability: 0.9,
            },
          ]
        : { [question.id]: { type: "noul", noul: 0.9 } };
    return Response.json({
      model: JSON.parse(init.body).model,
      answers,
      usage: { input_tokens: 1, output_tokens: 0 },
    });
  };
  const client = u.createPolicyClient({
    adapters: targets.map((t) => t.adapter),
    fetch,
    env: { FAKE_SYSTEMONE_API_KEY: "synthetic", OPENAI_API_KEY: "synthetic" },
  });
  const result = await client.decide(definition, {}, policy);
  const actual = {
    sent,
    outcomes: result.attempts.map((a) => a.outcome),
    error: result.error?.type ?? null,
  };
  assert.deepEqual(
    actual,
    {
      sent: v.sent,
      outcomes: v.outcomes,
      error: v.error,
    },
    v.id,
  );
  observations.push({ id: "validation-origin/" + v.id, ...actual });
}
async function repeatedDecisions(fallback) {
  const ticket = { text: "I was charged twice." };
  const probabilities = {
    billing: 0.8,
    technical: 0.15,
    fraud: 0.05,
  };
  const question = {
    id: "team",
    kind: "choice",
    instructions: "Choose a support team.",
    options: [
      { id: "billing", description: "Payments" },
      { id: "technical", description: "Technical issues" },
      { id: "fraud", description: "Suspected fraud" },
    ],
  };
  const families = fallback ? ["systemone", "decisions"] : ["systemone"];
  const targets = families.map((family) =>
    setup({
      family,
      model: family === "systemone" ? "jev-fixture" : "decisions-fixture",
      questions: [question],
      acceptance: "strict",
      captureRaw: false,
    }),
  );
  const definition = u.defineDecision({
    ...targets[0].definition,
    contract: "support.triage",
    tiers: targets.map((target) => target.tier),
  });
  const routing = {
    targets: targets.map((target) => target.policy.targets[0]),
    on: fallback ? [u.FailureReason.ProviderUnavailable] : [],
  };
  const sent = [];
  const fetch = async (url, init) => {
    const family = new URL(url).pathname.split("/").pop();
    const body = String(init.body);
    sent.push({ family, body });
    const request = JSON.parse(body);
    const state = family === "systemone" ? request.state : request.input[0].content[0].data;
    assert.deepEqual(state, ticket);
    if (fallback && sent.length === 1) return Response.json({}, { status: 529 });
    const choice = {
      type: "choice",
      choice: "billing",
      confidence: 0.65,
    };
    const answers =
      family === "systemone"
        ? { team: { ...choice, probabilities } }
        : [
            {
              ...choice,
              name: "team",
              probabilities: Object.entries(probabilities).map(([value, probability]) => ({
                value,
                probability,
              })),
            },
          ];
    return Response.json({
      model: request.model,
      answers,
      usage: { input_tokens: 8, output_tokens: 0 },
    });
  };
  const options = {
    routing,
    fetch,
    adapters: targets.map((target) => target.adapter),
    now: () => 0,
    env: { FAKE_SYSTEMONE_API_KEY: "synthetic", OPENAI_API_KEY: "synthetic" },
    hookIds: {
      input: "conformance/input-1",
      clock: "conformance/clock-1",
      transport: "conformance/transport-1",
    },
  };
  const emitted = new u.UrimClient(options).emit(definition);
  const lock = u.createExecutionLock(emitted);
  sdkIdentities.push({
    hash: emitted.hash,
    behaviors: emitted.document.behaviors,
    pins: emitted.document.pins,
  });
  const client = new u.UrimClient({
    ...options,
    mode: "prod",
    registrations: [{ definition, lock }],
  });
  const decide = () => client.decide(definition, ticket);

  function verify(id, results, expectedSends, expectedAttempts) {
    assert.deepEqual(
      sent.map((send) => send.family),
      expectedSends,
    );
    const answers = results.map((result, i) => {
      assert.ok(result.ok, JSON.stringify(result.error));
      assert.equal(result.envelope.contract.id, "support.triage");
      assert.equal(result.envelope.contract.hash, lock.contract.hash);
      assert.deepEqual(
        result.attempts.map((attempt) => attempt.outcome),
        expectedAttempts[i],
      );
      const [outcome] = result.envelope.outcomes;
      assert.equal(outcome.id, "team");
      assert.equal(outcome.status, "answered");
      assert.equal(outcome.answer.kind, "choice");
      assert.equal(outcome.answer.selectedOptionId, "billing");
      return outcome.answer;
    });
    assert.deepEqual(answers[0], answers[1]);
    assert.equal(client.emit(definition).hash, lock.contract.hash);
    observations.push({
      id: "dispatch/" + id,
      sends: expectedSends,
      attempts: expectedAttempts,
      answers,
      lock: lock.contract.hash,
    });
  }

  if (fallback) {
    const first = await decide();
    const second = await decide();
    verify(
      "fallback-then-new-call",
      [first, second],
      ["systemone", "decisions", "systemone"],
      [["provider_unavailable", "ok"], ["ok"]],
    );
    assert.equal(first.envelope.fallback.reason, "provider_unavailable");
    assert.equal(second.envelope.fallback, null);
    return;
  }
  const sequential = [await decide(), await decide()];
  verify("sequential", sequential, ["systemone", "systemone"], [["ok"], ["ok"]]);
  assert.equal(sent[0].body, sent[1].body);
  sent.length = 0;
  const concurrent = await Promise.all([decide(), decide()]);
  verify("concurrent", concurrent, ["systemone", "systemone"], [["ok"], ["ok"]]);
  assert.equal(sent[0].body, sent[1].body);
}

await repeatedDecisions(false);
await repeatedDecisions(true);

function controlTarget(family, { provider, selector, endpoint, source }, limits, support = "supported") {
  return {
    tierId: provider + "/" + selector + "@fixture-1",
    endpoint,
    capability: {
      id: "offline-control",
      revision: "1",
      profile: "urim/poc-1",
      adapterRevision: "urim/request-1",
      provider,
      family,
      model: selector,
      endpoint,
      apiVersion: null,
      featureHeaders: {},
      support,
      questionKinds: ["binary", "choice", "ordinal"],
      maxQuestions: 2,
      ...limits,
      sources: [source],
    },
  };
}

async function executeBuiltIn(
  request,
  fetch,
  control = providerControls[request.family],
  support = "supported",
) {
  const { provider, selector, endpoint, credentialEnv } = control;
  const definition = u.defineDecision({
    contract: "provider.controls",
    tiers: [{ provider, model: selector }],
    input: { parse: (value) => ({ ok: true, value }), toJSONSchema: () => ({ type: "object" }) },
    questions: request.questions,
    ...(request.imageField ? { imageField: request.imageField } : {}),
  });
  const client = new u.UrimClient({
    routing: {
      targets: [
        controlTarget(
          request.family,
          control,
          control.provider === "liquid"
            ? { maxChoiceOptions: 5, maxOrdinalLevels: 4 }
            : { maxChoiceOptions: 3, maxOrdinalLevels: 3 },
          support,
        ),
      ],
      acceptance: request.acceptance,
      captureRaw: request.captureRaw,
    },
    env: { [credentialEnv]: "mock-" + provider },
    fetch: async (url, init) => {
      assert.equal(String(url), endpoint);
      assert.equal(new Headers(init.headers).get("authorization"), "Bearer mock-" + provider);
      assert.equal(JSON.parse(init.body).model, selector);
      return fetch(url, init);
    },
  });
  return client.decide(definition, request.state);
}

await choiceOrder(true);
for (const { selector, reportedModel, pocVectors } of Object.values(providerControls)) {
  for (const { result: id, request: wireId } of pocVectors) {
    const fixture = cases.find((v) => v.id === id);
    const wire = wireId === undefined ? null : cases.find((v) => v.id === wireId);
    const { nativeReply, expected } = fixture;
    let sent = null;
    const result = await executeBuiltIn(wire?.request ?? fixture.request, async (_url, init) => {
      assert.equal(sent, null, id);
      sent = JSON.parse(init.body);
      if (nativeReply === undefined) return Response.json({}, { status: 401 });
      return Response.json({ ...nativeReply.body, model: reportedModel }, { status: nativeReply.status });
    });
    const error = result.error?.type ?? null;
    const projection = projected(result);
    if (wire !== null) assert.deepEqual(sent, { ...wire.expected.wire.body, model: selector }, wireId);
    if (expected.kind === "error") {
      assert.equal(error, expected.type, id);
      assert.equal(sent === null, expected.type === "invalid_definition", id);
    } else {
      assert.notEqual(sent, null, id);
      assert.deepEqual(
        projection,
        {
          ...expected.projection,
          modelIdentity: {
            requested: selector,
            returned: reportedModel,
            resolved: null,
          },
        },
        id,
      );
      assert.equal(result.ok, expected.projection.acceptance.status !== "rejected", id);
    }
    assert.equal(result.attempts.length, sent === null ? 0 : 1, id);
    observations.push({
      id: "built-in/" + id,
      calls: result.attempts.length,
      projection,
      error,
    });
  }
}
async function lifecycleControls(question) {
  const { catalog, inactive, adapterRevisions } = read("./model-lifecycle.json");
  for (const [provider, model, hint] of inactive) {
    const active = catalog[provider][0];
    for (const route of ["explicit", "default", "fallback"]) {
      const models = route === "fallback" ? [active, model] : [model];
      const targets = models.map((selector) => controlTarget(
        "systemone",
        {
          provider,
          selector,
          endpoint: u.DESCRIPTORS[provider].url,
          source: u.DESCRIPTORS[provider].sources[0],
        },
        { maxChoiceOptions: 3, maxOrdinalLevels: 4 },
      ));
      const definition = u.defineDecision({
        contract: "support.triage",
        tiers: models.map((model) => ({ provider, model })),
        input: { parse: (value) => ({ ok: true, value }), toJSONSchema: () => ({ type: "object" }) },
        questions: [question],
      });
      const routing = { targets };
      if (route !== "explicit") {
        routing.selection = {
          rules: [],
          otherwise: targets[0].tierId,
          onFailure: targets.slice(1).map(({ tierId }) => ({ reason: "provider_unavailable", tierId })),
        };
      }
      let calls = 0;
      const client = new u.UrimClient({
        routing,
        credentials: { [provider]: "mock" },
        fetch: async () => {
          calls++;
          return Response.json({}, { status: 503 });
        },
      });
      const plan = client.explain(definition, {});
      const result = await client.decide(definition, {});
      const id = "lifecycle/" + provider + "/" + model + "/" + route;
      assert.equal(calls, 0, id);
      assert.deepEqual(result.attempts, [], id);
      for (const checked of [plan, result]) {
        assert.equal(checked.error?.type, "invalid_definition", id);
        assert.ok(checked.error.message.includes(hint), id);
      }
      observations.push({
        id,
        calls,
        error: result.error.type,
      });
    }
  }
  for (const [provider, expected] of Object.entries(adapterRevisions)) {
    assert.equal(a.httpAdapter(u.DESCRIPTORS[provider]).revision, expected, provider);
  }
  for (const [name, models] of Object.entries(catalog)) {
    assert.deepEqual(u.decisionModels(name === "jev" ? providerControls.systemone.provider : name), models);
  }
}

async function liquidControls() {
  const control = {
    provider: "liquid",
    selector: liquid.selector,
    endpoint: liquid.endpoint,
    credentialEnv: "LIQUID_API_KEY",
    source: liquid.source,
  };
  const state = { text: "I was charged twice." };
  for (const { id, question, reply: body, selected, nativeValue } of liquid.cases) {
    let calls = 0;
    const result = await executeBuiltIn(
      {
        family: "systemone",
        state,
        questions: [question],
        acceptance: "strict",
        captureRaw: true,
      },
      async (_url, init) => {
        calls++;
        const q = JSON.parse(init.body).questions[question.id];
        if (question.kind === "ordinal")
          assert.deepEqual(
            q.criteria,
            question.levels.map((o) => o.description),
          );
        return Response.json(body);
      },
      control,
    );
    assert.equal(
      result.error?.type ?? null,
      selected === null ? "nonconformant_response" : null,
      id + ": " + JSON.stringify(result.error),
    );
    assert.equal(calls, 1, id);
    if (selected !== null) {
      const { answer } = result.envelope.outcomes[0];
      assert.equal(answer.selectedOptionId, selected, id);
      assert.equal(answer.nativeValue, nativeValue, id);
      if (question.kind !== "binary") {
        const nativeAnswer = body.answers[question.id];
        const declared = question.kind === "choice" ? question.options : question.levels;
        assert.deepEqual(
          answer.distribution,
          declared.map(({ id }, i) => ({
            optionId: id,
            probability: nativeAnswer.probabilities[question.kind === "choice" ? id : String(i)],
          })),
        );
        assert.equal(answer.confidence.nativeValue, nativeAnswer.confidence);
      }
      assert.deepEqual(result.envelope.raw, body);
      assert.deepEqual(result.envelope.modelIdentity, {
        requested: liquid.selector,
        returned: liquid.selector,
        resolved: null,
      });
    } else {
      assert.match(result.error.message, /distribution does not sum to one/);
    }
    observations.push({
      id: "liquid/" + id,
      calls,
      projection: projected(result),
      error: result.error?.type ?? null,
    });
  }

  const { preparedTriageRequest: native, syntheticTriageReply: body } = liquid;
  assert.equal(
    createHash("sha256")
      .update(JSON.stringify(native, null, 2) + "\n")
      .digest("hex"),
    liquid.preparedTriageSha256,
  );
  const { team } = native.questions;
  const question = {
    id: "team",
    kind: "choice",
    instructions: team.instructions,
    options: Object.entries(team.criteria).map(([id, description]) => ({ id, description })),
  };
  await lifecycleControls(question);
  const { catalog, photos } = read("./model-lifecycle.json");
  for (const selector of catalog.liquid) {
    for (const [format, photo] of Object.entries({ text: null, ...photos })) {
      const sent = [];
      const result = await executeBuiltIn(
        {
          family: "systemone",
          state: photo ? { ...state, photo } : state,
          imageField: photo ? "photo" : undefined,
          questions: [question],
          acceptance: "strict",
          captureRaw: false,
        },
        async (_, init) => {
          sent.push(JSON.parse(init.body));
          return Response.json({ ...body, model: selector });
        },
        { ...control, selector },
      );
      const id = "liquid/" + selector + "/" + format;
      assert.ok(result.ok, id + ": " + result.error?.message);
      const expected = { ...native, model: selector };
      if (photo) expected.images = [photo];
      assert.deepEqual(sent, [expected], id);
      assert.equal(result.envelope.outcomes[0].answer.selectedOptionId, "billing", id);
      observations.push({
        id,
        calls: sent.length,
        projection: projected(result),
      });
    }
  }
  const jevControl = providerControls.systemone;
  const controls = [jevControl, providerControls.decisions, control];
  const [jev, openai, liquidTarget] = controls.map((entry, i) =>
    controlTarget(i === 1 ? "decisions" : "systemone", entry, { maxChoiceOptions: 3, maxOrdinalLevels: 4 }),
  );
  const definition = u.defineDecision({
    contract: "support.triage",
    tiers: controls.map(({ provider, selector }) => ({ provider, model: selector })),
    input: { parse: (value) => ({ ok: true, value }), toJSONSchema: () => ({ type: "object" }) },
    questions: [question],
  });
  for (const { rate, status, expected } of liquid.triageRoutes) {
    const sent = [];
    const client = new u.UrimClient({
      routing: {
        targets: [jev, openai, liquidTarget],
        selection: {
          rules: [
            {
              id: "highVolume",
              field: "callsPerMinute",
              atLeast: 500,
              tierId: liquidTarget.tierId,
            },
          ],
          otherwise: jev.tierId,
          onFailure: [{ reason: "provider_unavailable", tierId: openai.tierId }],
        },
      },
      env: Object.fromEntries(controls.map((c) => [c.credentialEnv, "mock-" + c.provider])),
      credentials: { liquid: "explicit-liquid" },
      fetch: async (url, init) => {
        const target = controls.find((c) => c.endpoint === String(url));
        sent.push(target === jevControl ? "jev" : target.provider);
        const wire = JSON.parse(init.body);
        if (target === control) {
          assert.deepEqual(wire, native);
          assert.ok(init.body.includes('"criteria":' + JSON.stringify(team.criteria)));
          assert.equal(new Headers(init.headers).get("authorization"), "Bearer explicit-liquid");
          if (status !== 200) return Response.json({}, { status });
        }
        const answer = body.answers.team;
        const answers =
          target.provider === "openai"
            ? [
                {
                  ...answer,
                  name: "team",
                  probabilities: Object.entries(answer.probabilities).map(([value, probability]) => ({
                    value,
                    probability,
                  })),
                },
              ]
            : body.answers;
        return Response.json({
          ...body,
          model: target.reportedModel ?? liquid.selector,
          answers,
        });
      },
    });
    const result = await client.decide(definition, native.state, {
      routingContext: { callsPerMinute: rate },
    });
    const error = result.error?.type ?? null;
    assert.equal(error, status === 401 ? "auth" : null);
    assert.deepEqual(sent, expected);
    const attempts = result.attempts.map((a) => a.outcome);
    assert.deepEqual(
      attempts,
      status === 503 ? ["provider_unavailable", "ok"] : [status === 401 ? "auth" : "ok"],
    );
    const answer = result.envelope?.outcomes[0].answer ?? null;
    if (status !== 401) assert.equal(answer.selectedOptionId, "billing");
    observations.push({
      id: "liquid/triage/" + rate + "/" + status,
      sent,
      attempts,
      answer,
      error,
    });
  }
  const binary = liquid.cases.find((c) => c.id === "documented-binary").question;
  const held = await executeBuiltIn(
    {
      family: "systemone",
      state,
      questions: [binary],
      acceptance: "strict",
      captureRaw: false,
    },
    async () => assert.fail("An unknown capability must never dispatch"),
    control,
    "unknown",
  );
  assert.equal(held.error?.type, "invalid_definition");
  assert.deepEqual(held.attempts, []);
  observations.push({
    id: "liquid/unknown-capability",
    calls: 0,
    error: held.error.type,
  });
}
await liquidControls();

async function perplexityControls() {
  const { state, questions } = perplexity.request;
  const jev = providerControls.systemone;
  const limits = {
    maxQuestions: 3,
    maxChoiceOptions: 3,
    maxOrdinalLevels: 3,
  };
  const fallback = controlTarget("systemone", jev, limits);
  const input = { parse: (value) => ({ ok: true, value }), toJSONSchema: () => ({ type: "object" }) };

  for (const scenario of perplexity.cases) {
    const { id, selector, reportedModel, http, omitUsage, expected } = scenario;
    const primary = controlTarget(
      "systemone",
      {
        provider: "perplexity",
        selector,
        endpoint: perplexity.endpoint,
        source: perplexity.source,
      },
      limits,
    );
    const routing = {
      targets: [primary, fallback],
      on: ["provider_unavailable"],
      captureRaw: true,
    };
    const tiers = [
      { provider: "perplexity", model: selector },
      { provider: jev.provider, model: jev.selector },
    ];
    const definition = u.defineDecision({
      contract: "product.review",
      input,
      tiers,
      questions,
    });
    const sent = [];
    const client = new u.UrimClient({
      routing,
      env: { PERPLEXITY_API_KEY: "mock-perplexity", [jev.credentialEnv]: "mock-jev" },
      fetch: async (url, init) => {
        const first = String(url) === perplexity.endpoint;
        assert.equal(String(url), first ? perplexity.endpoint : jev.endpoint);
        sent.push(first ? "perplexity" : "jev");
        assert.equal(
          new Headers(init.headers).get("authorization"),
          first ? "Bearer mock-perplexity" : "Bearer mock-jev",
        );
        assert.deepEqual(JSON.parse(init.body), {
          model: first ? selector : jev.selector,
          state,
          questions: perplexity.wireQuestions,
        });
        const headers = { "x-request-id": "mock-decider-request" };
        if (first && http !== 200) return Response.json({}, { status: http, headers });
        const model = first ? reportedModel : jev.reportedModel;
        const body = {
          answers: perplexity.answers,
          ...(model === undefined ? {} : { model }),
          ...(omitUsage ? {} : { usage: perplexity.usage }),
        };
        return Response.json(body, { headers });
      },
    });
    const result = await client.decide(definition, state);
    const attempts = result.attempts.map((a) => a.outcome);
    assert.deepEqual(attempts, expected, id + ": " + JSON.stringify(result.error));
    assert.deepEqual(sent, http === 503 ? ["perplexity", "jev"] : ["perplexity"]);
    assert.equal(result.ok, expected.at(-1) === "ok");
    const projection = projected(result);
    if (result.ok) {
      assert.deepEqual(projection.modelIdentity, {
        requested: http === 503 ? jev.selector : selector,
        returned: http === 503 ? jev.reportedModel : reportedModel,
        resolved: null,
      });
      assert.deepEqual(result.attempts.at(-1).projection.modelIdentity, projection.modelIdentity);
      assert.equal(result.envelope.raw.model, projection.modelIdentity.returned);
      assert.deepEqual(
        projection.outcomes.map(({ id, answer }) => [id, answer.selectedOptionId]),
        [
          ["defect", "yes"],
          ["sentiment", "mixed"],
          ["severity", "unusable"],
        ],
      );
      const [, sentiment, severity] = projection.outcomes.map((o) => o.answer);
      assert.deepEqual(
        sentiment.distribution,
        questions[1].options.map(({ id }) => ({
          optionId: id,
          probability: perplexity.answers.sentiment.probabilities[id],
        })),
      );
      assert.equal(severity.nativeValue, perplexity.answers.severity.score);
      assert.deepEqual(
        severity.distribution,
        questions[2].levels.map(({ id }, i) => ({
          optionId: id,
          probability: perplexity.answers.severity.probabilities[String(i)],
        })),
      );
      assert.deepEqual(projection.usage, { inputTokens: 367, outputTokens: 3 });
      assert.equal(result.envelope.fallback?.reason ?? null, http === 503 ? "provider_unavailable" : null);
    }
    if (http !== 200) assert.equal(result.attempts[0].error.requestId, "mock-decider-request");
    observations.push({
      id: "perplexity/" + id,
      sent,
      attempts,
      projection,
      error: result.error?.type ?? null,
    });
  }

  assert.throws(
    () =>
      u.defineDecision({
        contract: "product.review",
        input,
        tiers: [{ provider: "perplexity", model: perplexity.cases[0].selector }],
        questions: [
          {
            id: "evidence",
            kind: "locate",
            instructions: "Find the fault report.",
          },
        ],
      }),
    { type: "invalid_definition", message: /unsupported kind/ },
  );
  assert.throws(() => u.RoutingPolicy.fromJSON({ targets: [fallback], mode: "web_grounding" }), {
    type: "invalid_definition",
  });
}
await perplexityControls();

async function sagemakerControls() {
  const { region, endpointName, endpoint, model, state, questions } = sagemaker;
  const pinned = sagemaker.pinnedTriage;
  for (const name of ["request", "reply"]) {
    assert.equal(
      createHash("sha256")
        .update(pinned[name + "Body"])
        .digest("hex"),
      pinned[name + "Sha256"],
    );
  }
  const triageState = JSON.parse(pinned.requestBody).state;
  const transportSetup = {
    region,
    endpointName,
    deploymentId: "fixture-account/container-revision-1",
  };
  const calls = [];
  let scenario;
  const invokeEndpoint = async (input, context) => {
    calls.push(input.EndpointName);
    assert.equal(context.region, region);
    assert.ok(context.signal instanceof AbortSignal);
    assert.equal(input.EndpointName, endpointName);
    assert.equal(input.Accept, "application/json");
    assert.equal(input.ContentType, "application/json");
    const body = new TextDecoder().decode(input.Body);
    if (scenario.id === "pinned-triage") assert.equal(body, pinned.requestBody);
    else {
      assert.deepEqual(JSON.parse(body), { state, questions: sagemaker.wireQuestions });
      assert.ok(body.includes('"criteria":' + sagemaker.rawChoiceCriteria));
    }
    // The TypeScript adapter receives bytes from its invocation callback.
    if (scenario.id === "read-timeout") {
      throw Object.assign(new Error("synthetic-sensitive-sdk-detail"), {
        name: "ReadTimeoutError",
        $metadata: { requestId: "fixture-invoke-id" },
      });
    }
    if (scenario.code) {
      throw Object.assign(new Error("synthetic-sensitive-sdk-detail"), {
        name: scenario.code,
        OriginalStatusCode: scenario.originalStatusCode,
        $metadata: { httpStatusCode: scenario.status, requestId: "fixture-invoke-id" },
      });
    }
    const reply = structuredClone(sagemaker.reply);
    if (scenario.id === "wrong-model") reply.model = "unreviewed-checkpoint";
    if (scenario.id === "missing-usage") delete reply.usage;
    if (scenario.id === "unknown-choice") reply.answers.team.choice = "unknown";
    if (scenario.id === "wrong-legend") reply.answers.severity.legend["0"] = "High";
    if (scenario.id === "four-decimal-rounding")
      reply.answers.team.probabilities = {
        "10": 0.3334,
        "2": 0.3334,
        "1": 0.3333,
      };
    if (scenario.id === "out-of-bound-distribution") reply.answers.team.probabilities["10"] = 1.0001;
    const json = scenario.id === "pinned-triage" ? pinned.replyBody : JSON.stringify(reply);
    const wireText =
      scenario.id === "truncated-body"
        ? json.slice(0, -1)
        : scenario.id === "duplicate-members"
          ? '{"a":1,"a":2}'
          : json;
    return {
      Body:
        scenario.id === "oversized-body"
          ? new Uint8Array(4 * 1024 * 1024 + 1)
          : new TextEncoder().encode(wireText),
      ContentType: scenario.id === "wrong-media" ? "text/plain" : "application/json",
      $metadata: { httpStatusCode: 200, requestId: "fixture-invoke-id" },
    };
  };
  const adapter = a.sagemakerDecider({ ...transportSetup, invokeEndpoint });
  assert.equal(adapter.endpoint, endpoint);
  const definition = u.defineDecision({
    contract: "payments.review",
    tiers: [{ provider: "aws", model }],
    questions,
    input: { parse: (value) => ({ ok: true, value }), toJSONSchema: () => ({ type: "object" }) },
  });
  const triage = u.defineDecision({
    ...definition,
    contract: "support.triage",
    questions: pinned.questions,
  });
  const target = controlTarget(
    "systemone",
    {
      provider: "aws",
      selector: model,
      endpoint,
      source: sagemaker.source,
    },
    {
      maxQuestions: 3,
      maxChoiceOptions: 3,
      maxOrdinalLevels: 3,
    },
  );
  const routing = { targets: [target], captureRaw: true };
  const options = {
    adapters: [adapter],
    routing,
    env: {},
    hookIds: { input: "sagemaker-fixture-input-1" },
  };
  const dev = new u.UrimClient(options);
  const locks = [definition, triage].map((definition) => {
    const emitted = dev.emit(definition);
    sdkIdentities.push({
      hash: emitted.hash,
      behaviors: emitted.document.behaviors,
      pins: emitted.document.pins,
    });
    return u.createExecutionLock(emitted);
  });
  const [lock, triageLock] = locks;
  const client = new u.UrimClient({
    ...options,
    mode: "prod",
    registrations: [
      { definition, lock },
      { definition: triage, lock: triageLock },
    ],
  });
  assert.throws(
    () =>
      new u.UrimClient({
        ...options,
        mode: "prod",
        registrations: [{ definition, lock }],
        adapters: [
          a.sagemakerDecider({
            ...transportSetup,
            deploymentId: "other-deployment",
            invokeEndpoint,
          }),
        ],
      }),
    { type: "lock_violation" },
  );
  for (scenario of sagemaker.cases) {
    const before = calls.length;
    const isPinned = scenario.id === "pinned-triage";
    const result = await (isPinned ? client.decide(triage, triageState) : client.decide(definition, state));
    const { attempts } = result;
    assert.equal(calls.length - before, 1, scenario.id);
    assert.deepEqual(
      attempts.map((a) => a.outcome),
      [scenario.expected],
      scenario.id,
    );
    assert.ok(!JSON.stringify(result).includes("synthetic-sensitive-sdk-detail"));
    if (result.ok) {
      const envelope = result.envelope;
      assert.equal(envelope.requestIds[target.tierId], "fixture-invoke-id");
      assert.deepEqual(envelope.modelIdentity, {
        requested: model,
        returned: model,
        resolved: null,
      });
      assert.deepEqual(
        envelope.outcomes.map((o) => o.answer.selectedOptionId),
        isPinned ? ["billing", "yes", "mid"] : ["yes", "10", "high"],
      );
      assert.equal(envelope.outcomes[2].answer.nativeValue, isPinned ? 1.125 : 1.6);
      assert.deepEqual(envelope.raw, isPinned ? JSON.parse(pinned.replyBody) : sagemaker.reply);
    } else if (scenario.code) {
      assert.equal(result.error.requestId, "fixture-invoke-id");
      assert.equal(result.error.status, scenario.status);
      if (scenario.originalStatusCode)
        assert.match(result.error.message, new RegExp(String(scenario.originalStatusCode)));
    }
    observations.push({
      id: "sagemaker/" + scenario.id,
      projection: projected(result),
      error: result.error?.type ?? null,
      calls: calls.length - before,
    });
  }
  const wrongEndpoint = endpoint.replace("us-east-2", "us-east-1");
  const misplaced = new u.UrimClient({
    ...options,
    routing: {
      targets: [
        {
          ...target,
          endpoint: wrongEndpoint,
          capability: { ...target.capability, endpoint: wrongEndpoint },
        },
      ],
    },
  });
  const before = calls.length;
  const failure = await misplaced.decide(definition, state);
  assert.equal(failure.error?.type, "invalid_definition");
  assert.equal(calls.length, before);
  observations.push({
    id: "sagemaker/endpoint-mismatch",
    calls: 0,
    error: failure.error.type,
  });

  const jev = providerControls.systemone;
  const backup = controlTarget("systemone", jev, {
    maxQuestions: 3,
    maxChoiceOptions: 3,
    maxOrdinalLevels: 3,
  });
  const withFallback = u.defineDecision({
    ...definition,
    tiers: [...definition.tiers, { provider: jev.provider, model: jev.selector }],
  });
  for (const route of sagemaker.routingCases) {
    scenario =
      route.primary === "read-timeout"
        ? { id: route.primary }
        : sagemaker.cases.find((s) => s.id === route.primary);
    const before = calls.length;
    let backupCalls = 0;
    const routed = new u.UrimClient({
      ...options,
      adapters: [adapter, a.httpAdapter(u.DESCRIPTORS[jev.provider])],
      routing: { targets: [target, backup], on: [route.on] },
      env: { [jev.credentialEnv]: "mock-jev" },
      fetch: async (url) => {
        assert.equal(String(url), jev.endpoint);
        backupCalls++;
        return Response.json({ ...sagemaker.reply, model: jev.reportedModel });
      },
    });
    const result = await routed.decide(withFallback, state);
    const attempts = result.attempts.map((a) => a.outcome);
    assert.deepEqual(attempts, route.attempts, route.id);
    assert.equal(calls.length - before, 1);
    assert.equal(backupCalls, route.attempts.length - 1);
    assert.equal(result.attempts[0].error.requestId, "fixture-invoke-id");
    assert.ok(!JSON.stringify(result).includes("synthetic-sensitive-sdk-detail"));
    if (route.attempts[0] === "timeout") assert.equal(result.attempts[0].timing.timeoutScope, "transport");
    if (backupCalls === 1) {
      assert.ok(result.ok);
      assert.equal(result.envelope.fallback.reason, route.on);
    } else {
      assert.equal(result.error?.type, route.attempts[0]);
    }
    observations.push({
      id: "sagemaker/" + route.id,
      calls: 1 + backupCalls,
      attempts,
      projection: projected(result),
    });
  }
}
await sagemakerControls();

async function geminiControls() {
  const fixture = gemini,
    jev = providerControls.systemone;
  const limits = {
    maxQuestions: 3,
    maxChoiceOptions: 3,
    maxOrdinalLevels: 3,
  };
  const target = controlTarget(
    "systemone",
    {
      provider: "google",
      selector: fixture.model,
      endpoint: fixture.endpoint,
      source: fixture.source,
    },
    limits,
  );
  target.apiVersion = target.capability.apiVersion = fixture.apiVersion;
  const backup = controlTarget("systemone", jev, limits);
  const adapter = a.geminiDecisions({ inputMode: "json-text" });
  const nativeBlockCases = fixture.httpBlockCodes.map((code) => ({
    id: "http-block/" + code,
    kind: "http-error",
    status: 400,
    code,
    attempts: ["refused"],
  }));
  const feedbackBlockCases = fixture.feedbackReasons.map((code) => ({
    id: "feedback-block/" + code,
    kind: "feedback-block",
    code,
    attempts: ["refused"],
  }));
  const blocks = [
    ...nativeBlockCases,
    ...feedbackBlockCases,
    {
      id: "conflicting-feedback",
      kind: "feedback-block",
      code: "safety",
      conflict: true,
      attempts: ["refused"],
    },
    {
      id: "unknown-feedback",
      kind: "feedback-block",
      code: "private-provider-detail",
      attempts: ["refused"],
    },
  ];
  const scenarios = [
    ...fixture.cases.map((s) => ({ ...s, acceptance: "strict" })),
    ...blocks.flatMap((s) =>
      ["strict", "partial"].map((acceptance) => ({
        ...s,
        id: acceptance + "/" + s.id,
        acceptance,
      })),
    ),
  ];
  const input = { parse: (value) => ({ ok: true, value }), toJSONSchema: () => ({ type: "object" }) };
  const tiers = [
    { provider: "google", model: fixture.model },
    { provider: jev.provider, model: jev.selector },
  ];
  const defaults = { adapters: [adapter, a.httpAdapter(u.DESCRIPTORS[jev.provider])] };
  const forbiddenDetail = "synthetic-sensitive-provider-text";
  for (const s of scenarios) {
    const questions = structuredClone(fixture.questions);
    if (s.reorder) questions[1].options.reverse();
    const definition = u.defineDecision({
      contract: "review.triage",
      input,
      tiers,
      questions,
    });
    const sends = [];
    const client = new u.UrimClient({
      ...defaults,
      routing: {
        targets: [target, backup],
        acceptance: s.acceptance,
        captureRaw: s.id === "valid-tie",
        on: ["provider_unavailable", "nonconformant_response", "acceptance_failed"],
      },
      env: {
        GOOGLE_API_KEY: s.clearPrimary ? "" : "google-key",
        GEMINI_API_KEY: "gemini-key",
        [jev.credentialEnv]: "mock-jev",
      },
      ...(s.override === undefined ? {} : { credentials: { google: s.override } }),
      fetch: async (url, init) => {
        if (String(url) === jev.endpoint) {
          sends.push("backup");
          return Response.json({
            model: jev.reportedModel,
            usage: { input_tokens: 42, output_tokens: 0 },
            answers: fixture.nativeAnswers,
          });
        }
        sends.push("google");
        assert.equal(String(url), fixture.endpoint);
        assert.equal(new Headers(init.headers).get("x-goog-api-key"), s.credential ?? "google-key");
        const wire = JSON.parse(init.body);
        assert.deepEqual(wire, {
          model: fixture.model,
          input: fixture.inputText,
          questions: fixture.wireQuestions,
        });
        assert.deepEqual(
          Object.keys(wire.questions.team.criteria),
          questions[1].options.map((o) => o.id),
        );
        if (s.kind === "timeout") throw new DOMException(forbiddenDetail, "TimeoutError");
        if (s.kind === "empty" || s.kind === "invalid") {
          return new Response(s.kind === "empty" ? "" : '{"answers":', {
            headers: { "content-type": "application/json" },
          });
        }
        if (s.kind === "http-error")
          return Response.json({ error: { code: s.code, message: forbiddenDetail } }, { status: s.status });
        if (s.kind === "feedback-block")
          return Response.json({
            answers: s.conflict ? fixture.nativeAnswers : {},
            prompt_feedback: {
              block_reason: s.code,
              ...(s.conflict ? { block_reason_message: forbiddenDetail } : {}),
            },
          });
        const body = { answers: structuredClone(fixture.nativeAnswers) };
        if (!s.noUsage) body.usage = s.badUsage ? { total_input_tokens: "invalid" } : fixture.usage;
        if (s.reportedModel) body.model = s.reportedModel;
        if (s.kind === "absent") delete body.answers;
        if (s.kind === "null") body.answers = null;
        if (s.kind === "empty-map") body.answers = {};
        if (s.kind === "array") body.answers = [];
        if (s.kind === "missing-answer") delete body.answers.flag;
        if (s.kind === "extra-answer") body.answers.extra = body.answers.flag;
        if (s.kind === "fake-refusal") body.answers.flag = { type: "refusal" };
        if (s.kind === "feedback-text") {
          body.answers = {};
          body.prompt_feedback = { block_reason_message: forbiddenDetail };
        }
        if (s.near)
          body.answers.team = {
            type: "choice",
            choice: "équipe",
            probabilities: {
              aide: 0.4499,
              équipe: 0.4501,
              "z-route": 0.1,
            },
            confidence: 0.4501,
          };
        return Response.json(body);
      },
    });
    const result = await client.decide(definition, fixture.state);
    assert.deepEqual(
      result.attempts.map((a) => a.outcome),
      s.attempts,
      s.id + ": " + JSON.stringify(result.error),
    );
    assert.deepEqual(
      sends,
      s.zeroSends ? [] : s.attempts.length === 2 ? ["google", "backup"] : ["google"],
      s.id,
    );
    assert.ok(!JSON.stringify(result).includes(forbiddenDetail), s.id);
    assert.equal(result.error?.type ?? null, s.attempts.at(-1) === "ok" ? null : s.attempts[0], s.id);
    const projection = projected(result);
    if (result.ok && sends.length === 1) {
      assert.deepEqual(projection.modelIdentity, {
        requested: fixture.model,
        returned: s.reportedModel ?? null,
        resolved: null,
      });
      assert.deepEqual(projection.usage, {
        inputTokens: s.noUsage ? null : 42,
        outputTokens: s.noUsage ? null : 0,
      });
      const [flag, team, level] = projection.outcomes.map((o) => o.answer);
      assert.equal(flag.nativeValue, 0);
      assert.equal(flag.selectedOptionId, "no");
      assert.deepEqual(
        team.distribution.map((p) => p.optionId),
        questions[1].options.map((o) => o.id),
      );
      assert.equal(team.selectedOptionId, s.near ? "équipe" : fixture.effectiveChoiceOrder[0]);
      assert.equal(level.nativeValue, 1.1);
      assert.equal(level.selectedOptionId, "high");
      if (s.id === "valid-tie")
        assert.deepEqual(result.envelope.raw, { answers: fixture.nativeAnswers, usage: fixture.usage });
    }
    if (result.error?.type === "refused") {
      assert.equal(result.envelope, null);
      assert.ok(!Object.hasOwn(result.attempts[0], "projection"));
      assert.ok(!result.error.message.includes("private-provider-detail"));
      assert.equal(result.error.status, s.status ?? 200);
    }
    observations.push({
      id: "gemini/" + s.id,
      sends,
      projection,
      error: result.error?.type ?? null,
    });
  }
  const invalid = u.defineDecision({
    contract: "review.triage",
    input,
    tiers,
    questions: [{ ...fixture.questions[0], id: "invalid id" }, ...fixture.questions.slice(1)],
  });
  let sends = 0;
  const dispatchGuard = {
    ...defaults,
    env: { GOOGLE_API_KEY: "google-key" },
    fetch: async () => {
      sends++;
      throw new Error("unexpected dispatch");
    },
  };
  const client = new u.UrimClient({ ...dispatchGuard, routing: { targets: [target, backup] } });
  assert.equal((await client.decide(invalid, fixture.state)).error?.type, "invalid_definition");
  assert.equal(sends, 0);
  observations.push({
    id: "gemini/invalid-question-id",
    sends: [],
    error: "invalid_definition",
  });
  const wrongEndpoint = "https://example.invalid/v1beta/decisions";
  const scoped = {
    ...target,
    endpoint: wrongEndpoint,
    capability: { ...target.capability, endpoint: wrongEndpoint },
  };
  const misplaced = new u.UrimClient({ ...dispatchGuard, routing: { targets: [scoped, backup] } });
  const valid = u.defineDecision({
    contract: "review.triage",
    input,
    tiers,
    questions: fixture.questions,
  });
  assert.equal((await misplaced.decide(valid, fixture.state)).error?.type, "invalid_definition");
  assert.equal(sends, 0);
  observations.push({
    id: "gemini/alternate-endpoint",
    sends: [],
    error: "invalid_definition",
  });
}
await geminiControls();

async function cloudflareControls() {
  const fixture = clef,
    jev = providerControls.systemone;
  const limits = {
    maxQuestions: 3,
    maxChoiceOptions: 3,
    maxOrdinalLevels: 3,
  };
  const adapter = a.cloudflareClef({ accountId: fixture.accountId });
  assert.equal(adapter.endpoint, fixture.endpoint);
  assert.throws(() => a.cloudflareClef({ accountId: "../other" }), { type: "invalid_definition" });
  assert.throws(() => a.cloudflareClef({ accountId: fixture.accountId + "\n" }), {
    type: "invalid_definition",
  });
  assert.throws(() => a.cloudflareClef({ accountId: fixture.accountId.slice(1) + "\n" }), {
    type: "invalid_definition",
  });
  const backup = controlTarget("systemone", jev, limits);
  const forbidden = "synthetic-provider-secret";
  const input = { parse: (value) => ({ ok: true, value }), toJSONSchema: () => ({ type: "object" }) };
  for (const c of fixture.cases) {
    const model = c.model ?? fixture.model;
    const endpoint = c.replace ? fixture.endpoint.replace(...c.replace) : fixture.endpoint;
    const target = controlTarget(
      "systemone",
      {
        provider: "cloudflare",
        selector: model,
        endpoint,
        source: fixture.source,
      },
      limits,
    );
    target.apiVersion = target.capability.apiVersion = c.version ?? fixture.apiVersion;
    if (c.feature)
      target.featureHeaders = target.capability.featureHeaders = { "x-candidate-feature": "enabled" };
    const questions = structuredClone(fixture.questions);
    if (c.questionId) questions[0].id = c.questionId;
    const definition = u.defineDecision({
      contract: "support.triage",
      input,
      questions,
      tiers: [
        { provider: "cloudflare", model },
        { provider: jev.provider, model: jev.selector },
      ],
    });
    const sends = [];
    const reply = structuredClone(fixture.reply);
    if (c.code !== undefined) {
      reply.success = false;
      reply.errors = [{ code: c.code, message: forbidden }];
      if (!c.withResult) reply.result = null;
    }
    if (c.conflict) reply.errors = [{ code: 3040, message: forbidden }];
    if (c.outerMetadata) Object.assign(reply, { model: reply.result.model, usage: reply.result.usage });
    if (c.omit) delete reply.result[c.omit];
    const scoped = c.wirePatch
      ? {
          ...adapter,
          sendCompiled(compiled, io) {
            const wire = { ...compiled.wire, body: { ...compiled.wire.body, ...c.wirePatch } };
            return adapter.sendCompiled({ ...compiled, wire }, io);
          },
        }
      : adapter;

    const client = new u.UrimClient({
      adapters: [scoped, a.httpAdapter(u.DESCRIPTORS[jev.provider])],
      routing: {
        targets: [target, backup],
        captureRaw: c.id === "wrapped-answers",
        on: ["provider_unavailable"],
      },
      env: { CLOUDFLARE_AUTH_TOKEN: "mock-cloudflare", [jev.credentialEnv]: "mock-jev" },
      fetch: async (url, init) => {
        if (String(url) === jev.endpoint) {
          sends.push("backup");
          return Response.json({ ...fixture.reply.result, model: jev.reportedModel });
        }
        sends.push("cloudflare");
        assert.equal(String(url), fixture.endpoint, c.id);
        assert.equal(init.redirect, "error");
        assert.equal(init.method, "POST");
        assert.equal(new Headers(init.headers).get("authorization"), "Bearer mock-cloudflare");
        assert.deepEqual(JSON.parse(init.body), fixture.wire);
        assert.deepEqual(
          init.body.match(/"criteria":\{"10":"Checkout","2":"Billing","1":"General"\}/)?.length,
          1,
        );
        const headers = {
          "content-type": c.media ?? "application/json",
          "cf-ray": "edge-only",
          "x-request-id": "unverified-header",
        };
        if (c.redirect) headers.location = jev.endpoint;
        return new Response(c.raw ?? JSON.stringify(c.flat ? reply.result : reply), {
          status: c.status ?? 200,
          headers,
        });
      },
    });
    const result = await client.decide(definition, fixture.state);
    const noSends = c.replace || c.model || c.version || c.feature || c.wirePatch || c.questionId;
    assert.deepEqual(
      sends,
      noSends ? [] : c.attempts.length === 2 ? ["cloudflare", "backup"] : ["cloudflare"],
      c.id,
    );
    const error = result.error?.type ?? null;
    assert.equal(
      error,
      noSends ? "invalid_definition" : c.attempts.at(-1) === "ok" ? null : c.attempts[0],
      c.id,
    );
    if (!noSends)
      assert.deepEqual(
        result.attempts.map((a) => a.outcome),
        c.attempts,
        c.id,
      );
    assert.ok(!JSON.stringify(result).includes(forbidden), c.id);
    const projection = projected(result);
    if (c.id === "wrapped-answers") {
      assert.deepEqual(projection.modelIdentity, {
        requested: fixture.model,
        returned: "clef-flash",
        resolved: null,
      });
      assert.deepEqual(projection.usage, { inputTokens: 42, outputTokens: 0 });
      const [flag, queue, severity] = projection.outcomes.map((row) => row.answer);
      assert.equal(flag.selectedOptionId, "yes");
      assert.equal(flag.confidence.source, "urim_derived");
      assert.equal(queue.selectedOptionId, "10");
      assert.equal(queue.confidence.nativeValue, 0.7);
      assert.deepEqual(
        queue.distribution.map((p) => p.optionId),
        ["10", "2", "1"],
      );
      assert.equal(severity.nativeValue, 1.7);
      assert.deepEqual(result.envelope.raw, reply);
      assert.ok(
        !JSON.stringify(result).includes("edge-only") &&
          !JSON.stringify(result).includes("unverified-header"),
      );
    }
    observations.push({
      id: "cloudflare/" + c.id,
      sends,
      projection,
      error,
    });
  }
}
await cloudflareControls();

async function microsoftControls() {
  const f = foundry,
    jev = providerControls.systemone;
  const input = { parse: (value) => ({ ok: true, value }), toJSONSchema: () => ({ type: "object" }) };
  const limits = {
    maxQuestions: 3,
    maxChoiceOptions: 3,
    maxOrdinalLevels: 3,
  };
  const backup = controlTarget("systemone", jev, limits);
  const forbidden = "synthetic-sensitive-token-error";
  const credentials = ["env-key", "other-key", "env-token", "explicit-token", "token-1", "token-2"];
  const configure = (options) =>
    a.microsoftDecisions({
      resourceEndpoint: f.resourceEndpoint,
      deployment: f.deployment,
      ...options,
    });
  assert.throws(() => configure({ resourceEndpoint: "https://example.invalid" }), {
    type: "invalid_definition",
  });
  assert.throws(() => configure({ resourceEndpoint: f.resourceEndpoint + "/api/projects/demo" }), {
    type: "invalid_definition",
  });
  assert.throws(() => configure({ resourceEndpoint: f.resourceEndpoint + ":444" }), {
    type: "invalid_definition",
  });

  for (const c of f.cases) {
    const sends = [];
    let tokenCalls = 0;
    const getToken = async (scope, signal) => {
      tokenCalls++;
      assert.equal(scope, "https://cognitiveservices.azure.com/.default");
      assert.equal(signal.aborted, false);
      if (c.throw) throw new Error(forbidden);
      return c.emptyToken ? "" : "token-" + tokenCalls;
    };
    const adapter = configure({
      resourceEndpoint: (c.resource ?? f.resourceEndpoint) + "/",
      auth: c.auth ?? "api-key",
      ...(c.refresh ? { getToken } : {}),
    });
    assert.equal(adapter.endpoint, (c.resource ?? f.resourceEndpoint) + "/providers/microsoft/v1/systemone");
    const model = c.model ?? f.deployment,
      endpoint = c.targetEndpoint ?? adapter.endpoint;
    const target = controlTarget(
      "systemone",
      {
        provider: "microsoft",
        selector: model,
        endpoint,
        source: f.source,
      },
      limits,
    );
    target.apiVersion = target.capability.apiVersion = c.version ?? f.apiVersion;
    const questions = structuredClone(f.questions);
    if (c.imageQuestion) questions[1].options[0].description = "Inspect image:photo.png";
    if (c.imageInstructions) questions[0].instructions = "Inspect image:photo.png";
    if (c.imageBinaryCriterion) questions[0].criteria[c.imageBinaryCriterion] = "Inspect image:photo.png";
    if (c.imageOrdinal) questions[2].levels[1].description = "Visible damage in [photo]";
    const definition = u.defineDecision({
      contract: "support.triage",
      input,
      questions,
      tiers: [
        { provider: "microsoft", model },
        { provider: jev.provider, model: jev.selector },
      ],
    });
    const state = c.badInput
      ? ""
      : c.imageState
        ? { report: "Inspect image:photo.png" }
        : c.bracketImageState
          ? { report: [{ attachment: "[photo]" }] }
          : f.state;
    const reply = structuredClone(f.reply);
    if (c.omit) delete reply[c.omit];
    if (c.badUsage) reply.usage.input_tokens = "bad";
    if (c.returned) reply.model = c.returned;
    if (c.legend) reply.answers.severity.legend = c.legend;
    if (c.fakeRefusal) reply.answers.repeat = { type: "refusal", reason: forbidden };

    const client = new u.UrimClient({
      adapters: [adapter, a.httpAdapter(u.DESCRIPTORS[jev.provider])],
      routing: {
        targets: [target, backup],
        captureRaw: c.id === "score-legend",
        on: ["provider_unavailable"],
      },
      env: {
        AZURE_API_KEY: "env-key",
        AZURE_ENTRA_TOKEN: "env-token",
        [jev.credentialEnv]: "mock-jev",
      },
      ...(c.override === undefined ? {} : { credentials: { microsoft: c.override } }),
      fetch: async (url, init) => {
        if (String(url) === jev.endpoint) {
          sends.push("backup");
          return Response.json({
            ...f.reply,
            model: jev.reportedModel,
            answers: {
              ...f.reply.answers,
              severity: {
                ...f.reply.answers.severity,
                legend: {
                  "0": "Minor",
                  "1": "Major",
                  "2": "Critical",
                },
              },
            },
          });
        }
        sends.push("microsoft");
        if (c.sends === 0) return Response.json(reply);
        assert.equal(String(url), adapter.endpoint, c.id);
        assert.equal(init.method, "POST");
        assert.equal(init.redirect, "error");
        const headers = new Headers(init.headers);
        const auth = c.repeat ? c.headers[1] + tokenCalls : c.headers?.[1];
        assert.equal(headers.get(c.headers?.[0] ?? "api-key"), auth ?? "env-key");
        assert.equal(headers.has(c.headers?.[0] === "authorization" ? "api-key" : "authorization"), false);
        assert.deepEqual(JSON.parse(init.body), f.wire);
        assert.ok(init.body.includes('"criteria":{"10":"Checkout","2":"Billing","1":"Accounts"}'));
        return Response.json(c.status ? { error: { message: forbidden } } : reply, {
          status: c.status ?? 200,
          headers: {
            "apim-request-id": "mock-foundry-request",
            ...(c.status === 302 ? { location: "https://example.invalid" } : {}),
          },
        });
      },
    });

    for (let call = 0; call < (c.repeat ?? 1); call++) {
      const result = await client.decide(definition, state);
      const error = result.error?.type ?? null;
      const projection = projected(result);
      if (c.attempts)
        assert.deepEqual(
          result.attempts.map((a) => a.outcome),
          c.attempts,
          c.id,
        );
      assert.deepEqual(
        sends,
        c.sends === 0
          ? []
          : c.attempts.length === 2
            ? ["microsoft", "backup"]
            : Array(call + 1).fill("microsoft"),
        c.id,
      );
      assert.equal(error, c.error ?? (c.attempts.at(-1) === "ok" ? null : c.attempts[0]), c.id);
      const trace = JSON.stringify(result);
      assert.ok(
        [forbidden, f.state.subject, ...credentials].every((value) => !trace.includes(value)),
        c.id,
      );
      if (result.ok && c.attempts.length === 1) {
        assert.deepEqual(projection.modelIdentity, {
          requested: f.deployment,
          returned: reply.model ?? null,
          resolved: null,
        });
        assert.deepEqual(projection.usage, {
          inputTokens: reply.usage?.input_tokens ?? null,
          outputTokens: reply.usage?.output_tokens ?? null,
        });
        const [repeat, queue, severity] = projection.outcomes.map((row) => row.answer);
        assert.equal(repeat.nativeValue, 0);
        assert.equal(repeat.selectedOptionId, "no");
        assert.equal(queue.selectedOptionId, "10");
        assert.equal(queue.confidence.nativeValue, 0.74);
        assert.deepEqual(
          queue.distribution.map((row) => row.optionId),
          ["10", "2", "1"],
        );
        assert.equal(severity.nativeValue, 1.65);
        assert.equal(severity.selectedOptionId, "high");
        assert.equal(severity.confidence.nativeValue, 0.61);
        assert.ok(JSON.stringify(result).includes("mock-foundry-request"));
        if (c.id === "score-legend") assert.deepEqual(result.envelope.raw, reply);
        else assert.equal(Object.hasOwn(result.envelope, "raw"), false);
      }
      observations.push({
        id: "microsoft/" + c.id + "/" + call,
        sends: [...sends],
        projection,
        error,
      });
    }
    const expectedTokenCalls = c.refresh && c.override === undefined ? (c.repeat ?? 1) : 0;
    assert.equal(tokenCalls, expectedTokenCalls, c.id);
  }
}
await microsoftControls();

if (process.env.URIM_CONFORMANCE_IDENTITIES)
  writeFileSync(process.env.URIM_CONFORMANCE_IDENTITIES, JSON.stringify(sdkIdentities));
if (process.env.URIM_CONFORMANCE_OUTPUT)
  writeFileSync(process.env.URIM_CONFORMANCE_OUTPUT, JSON.stringify(observations));
console.log("POC Node conformance: " + observations.length + " independently specified HTTP cases passed");
