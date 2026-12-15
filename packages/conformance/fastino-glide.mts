import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  CapabilityProfileVersion,
  CapabilitySupport,
  ErrorCode,
  NativeCamp,
  Provider,
  QuestionKind,
  RequestAdapterRevision,
  UrimClient,
  defineDecision,
  readAnswer,
  type ChoiceQuestion,
  type RoutingPolicy,
} from "@voidal-ubiety/urim";
import { fastinoGlide } from "@voidal-ubiety/urim/adapters";

enum Queue {
  Billing = "billing",
  Technical = "technical",
  Fraud = "fraud",
}

const fixture = JSON.parse(readFileSync(new URL("./fastino-glide.json", import.meta.url), "utf8"));
const { endpoint, request, reply } = fixture;
const provider = Provider.Fastino;
const model = "fastino/GLiDE";
const { instructions, criteria } = request.questions.team;
const team: ChoiceQuestion<Queue> = {
  id: "team",
  kind: QuestionKind.Choice,
  instructions,
  options: Object.values(Queue).map((id) => ({ id, description: criteria[id] })),
};
const definition = defineDecision({
  contract: "support.triage",
  input: {
    parse: (value) =>
      typeof value === "object" && value !== null && "text" in value && typeof value.text === "string"
        ? { ok: true, value: { text: value.text } }
        : { ok: false, issues: [{ path: "text", message: "Expected text" }] },
    toJSONSchema: () => ({ type: "object" }),
  },
  questions: [team],
  tiers: [{ provider, model }],
});
const routing = {
  targets: [
    {
      tierId: `${provider}/${model}@fixture`,
      endpoint,
      capability: {
        id: "fastino-text-choice",
        revision: "1",
        profile: CapabilityProfileVersion.Poc1,
        adapterRevision: RequestAdapterRevision.Request1,
        provider,
        family: NativeCamp.Systemone,
        model,
        endpoint,
        apiVersion: null,
        featureHeaders: {},
        support: CapabilitySupport.Supported,
        questionKinds: [QuestionKind.Choice],
        maxQuestions: 1,
        maxChoiceOptions: 3,
        maxOrdinalLevels: null,
        sources: [fixture.provenance.interface],
      },
    },
  ],
} satisfies RoutingPolicy;

let sends = 0;
let status = 200;
let response = reply;
const client = new UrimClient({
  routing,
  adapters: [fastinoGlide()],
  env: { FASTINO_API_KEY: "fixture-only" },
  fetch: async (url, init) => {
    sends++;
    assert.equal(String(url), endpoint);
    assert.equal(init?.method, "POST");
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("x-api-key"), "fixture-only");
    assert.equal(headers.has("authorization"), false);
    assert.deepEqual(JSON.parse(String(init?.body)), request);
    return Response.json(response, { status, headers: { "retry-after": "3" } });
  },
});
const result = await client.decide(definition, request.state);
assert.ok(result.ok);
const queue: Queue | undefined = readAnswer(result, team)?.selectedOptionId;
assert.equal(queue, Queue.Billing);
assert.equal(sends, 1);
assert.equal(result.attempts.length, 1);
assert.deepEqual(result.envelope.modelIdentity, {
  requested: model,
  returned: "glide",
  resolved: null,
});
const outcome = result.envelope.outcomes[0];
assert.ok(outcome?.status === "answered" && outcome.answer.kind === QuestionKind.Choice);
assert.equal(outcome.answer.confidence.value, 0.75);
assert.equal(outcome.answer.confidence.source, "native");
assert.deepEqual(outcome.answer.distribution?.map((item) => item.probability), [0.85, 0.1, 0.05]);
console.log(queue, sends);

// @ts-expect-error External JSON with a non-text value must also fail at runtime.
const invalid = await client.decide(definition, { text: 1 });
assert.equal(invalid.error?.type, ErrorCode.InvalidInput);
assert.equal(sends, 1);
for (const [code, expected] of [
  [401, ErrorCode.Auth],
  [425, ErrorCode.ProviderUnavailable],
  [429, ErrorCode.RateLimited],
] as const) {
  status = code;
  response = {};
  const rejected = await client.decide(definition, request.state);
  assert.ok(!rejected.ok);
  assert.equal(rejected.error.type, expected);
  assert.equal(rejected.attempts.length, 1);
  if (code !== 401) assert.equal(rejected.error.retryAfterMs, 3000);
}
status = 200;
const choice = reply.answers.team;
for (const malformed of [
  { ...reply, answers: { team: { ...choice, probabilities: undefined } } },
  { ...reply, answers: { team: { ...choice, choice: "foreign" } } },
  { ...reply, model: "another-engine" },
  { ...reply, answers: { team: { ...choice, confidence: 0.85 } } },
]) {
  response = malformed;
  const rejected = await client.decide(definition, request.state);
  assert.equal(rejected.error?.type, ErrorCode.NonconformantResponse);
}
assert.equal(sends, 8);
