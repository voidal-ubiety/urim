import assert from "node:assert/strict";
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
  type CapabilityProfile,
  type ChoiceQuestion,
  type DecisionResult,
  type RoutingPolicy,
  type SchemaAdapter,
} from "@voidal-ubiety/urim";

enum Queue {
  Billing = "billing",
  Technical = "technical",
  Fraud = "fraud",
}

type Ticket = { text: string };
const input: SchemaAdapter<Ticket> = {
  parse: (value) =>
    value !== null && typeof value === "object" && "text" in value && typeof value.text === "string"
      ? { ok: true, value: { text: value.text } }
      : { ok: false, issues: [{ path: "text", message: "Expected a ticket message" }] },
  toJSONSchema: () => ({
    type: "object",
    properties: { text: { type: "string" } },
    required: ["text"],
  }),
};
const team: ChoiceQuestion<Queue> = {
  id: "team",
  kind: QuestionKind.Choice,
  instructions: "Choose the team.",
  options: [
    { id: Queue.Billing, description: "Payments and invoices" },
    { id: Queue.Technical, description: "Application or integration problems" },
    { id: Queue.Fraud, description: "Suspected fraudulent activity" },
  ],
};
const provider = Provider.TypeSafe;
const model = "jev-latest";
const endpoint = "https://api.typesafe.ai/v1/systemone";
const definition = defineDecision({
  contract: "support.triage",
  input,
  questions: [team],
  tiers: [{ provider, model }],
});
const capability: CapabilityProfile = {
  id: "triage-fixture",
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
  sources: ["https://example.invalid/support-triage"],
};
const routing: RoutingPolicy = {
  targets: [
    {
      tierId: `${provider}/${model}@fixture-1`,
      endpoint,
      capability,
    },
  ],
};

const ticket = { text: "I was charged twice." };
let sends = 0;
const client = new UrimClient({
  routing,
  credentials: { [provider]: "fixture-only" },
  fetch: async (url, init) => {
    sends++;
    assert.equal(String(url), endpoint);
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer fixture-only");
    const request = JSON.parse(String(init?.body));
    assert.deepEqual(request.state, ticket);
    assert.deepEqual(Object.keys(request.questions.team.criteria), Object.values(Queue));
    if (sends === 2) return Response.json({}, { status: 401 });
    return Response.json({
      model: "jev-1.14.0",
      usage: { input_tokens: 8, output_tokens: 0 },
      answers: {
        team: {
          type: "choice",
          choice: "billing",
          confidence: 0.65,
          probabilities: {
            billing: 0.8,
            technical: 0.15,
            fraud: 0.05,
          },
        },
      },
    });
  },
});

const result: DecisionResult = await client.decide(definition, ticket);
assert.ok(result.ok);
const queue: Queue | undefined = readAnswer(result, team)?.selectedOptionId;
assert.equal(queue, Queue.Billing);
assert.equal(sends, 1);
assert.equal(result.attempts.length, 1);
assert.equal(readAnswer(result, { ...team, id: "another-question" }), undefined);

const rejected: DecisionResult = await client.decide(definition, ticket);
assert.ok(!rejected.ok);
assert.equal(rejected.error.type, ErrorCode.Auth);
assert.equal(rejected.error.status, 401);
assert.equal(rejected.error.tier, routing.targets[0]?.tierId);
assert.ok(rejected.error.message);
assert.equal(readAnswer(rejected, team), undefined);
assert.equal(rejected.attempts.length, 1);
assert.equal(sends, 2);
console.log("billing 1; auth 401 1");

if (false) {
  // @ts-expect-error The SDK no longer publishes a second authored question type.
  type RemovedQuestion = import("@voidal-ubiety/urim").QuestionV2;
  // @ts-expect-error An ordered decision cannot declare ordinal levels on a choice.
  defineDecision({ ...definition, questions: [{ ...team, levels: team.options }] });
  void (undefined as RemovedQuestion | undefined);
}
