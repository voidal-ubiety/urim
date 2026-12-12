import { strict as assert } from "node:assert";
import {
  AcceptanceMode,
  CapabilitySupport,
  ClientMode,
  createExecutionLock,
  defineDecision,
  ErrorCode,
  FailureReason,
  NativeCamp,
  OutcomeStatus,
  parseExecutionLock,
  Provider,
  QuestionKind,
  readDecisionEnvelope,
  serializeExecutionLock,
  UrimClient,
  type HookIds,
  type RoutingFallback,
  RoutingPolicy,
  type RoutingRule,
  type RoutingSelection,
  type SchemaAdapter,
} from "@voidal-ubiety/urim";

type Ticket = { text: string };
const input: SchemaAdapter<Ticket> = {
  parse: (value) =>
    typeof value === "object" && value !== null && "text" in value && typeof value.text === "string"
      ? { ok: true, value: { text: value.text } }
      : { ok: false, issues: [{ path: "text", message: "Expected text" }] },
  toJSONSchema: () => ({
    type: "object",
    required: ["text"],
    properties: { text: { type: "string" } },
  }),
};
const model = "jev-latest";
const endpoint = "https://api.typesafe.ai/v1/systemone";
const options = [
  { id: "billing", description: "Payments and invoices" },
  { id: "technical", description: "Application or integration problems" },
  { id: "fraud", description: "Suspected fraudulent activity" },
];
const definition = defineDecision({
  contract: "support.triage",
  input,
  tiers: [{ provider: Provider.TypeSafe, model }],
  questions: [
    {
      id: "team",
      kind: QuestionKind.Choice,
      instructions: "Choose the team.",
      options,
    },
  ],
});
const tierId = `typesafe/${model}@fixture-1`;
const rule = {
  id: "highVolume",
  field: "site.callsPerMinute",
  atLeast: 500,
  tierId,
} satisfies RoutingRule;
const onFailure: readonly RoutingFallback[] = [];
const selection = {
  rules: [rule],
  otherwise: tierId,
  onFailure,
} satisfies RoutingSelection;
const routing = {
  targets: [
    {
      tierId,
      endpoint,
      capability: {
        id: "triage-fixture",
        revision: "1",
        profile: "urim/poc-1",
        adapterRevision: "urim/request-1",
        provider: Provider.TypeSafe,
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
      },
    },
  ],
  selection,
  acceptance: AcceptanceMode.Strict,
} satisfies RoutingPolicy;
let sends = 0;
const clientOptions = {
  routing,
  credentials: { [Provider.TypeSafe]: "fixture-only" },
  fetch: (async (url, init) => {
    sends++;
    assert.equal(String(url), endpoint);
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer fixture-only");
    assert.ok(!String(init?.body).includes("callsPerMinute"));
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
  }) satisfies typeof fetch,
};
const unbound = new UrimClient(clientOptions).emit(definition);
assert.deepEqual(unbound.limitations, ["unbound callback: input", "unbound callback: transport"]);
assert.throws(() => createExecutionLock(unbound), { type: ErrorCode.LockViolation });
assert.equal(sends, 0);

const hookIds: HookIds = { input: "ticket-1", transport: "mock-1" };
const client = new UrimClient({ ...clientOptions, hookIds });
const emitted = client.emit(definition);
const imported = RoutingPolicy.fromJSON(JSON.parse(JSON.stringify(routing)));
assert.equal(
  new UrimClient({
    ...clientOptions,
    hookIds,
    routing: imported,
  }).emit(definition).hash,
  emitted.hash,
);
const serialized = serializeExecutionLock(createExecutionLock(emitted));
const lock = parseExecutionLock(JSON.parse(serialized));
assert.ok(lock.ok);
assert.equal(lock.lock.contract.hash, emitted.hash);
assert.equal(serializeExecutionLock(lock.lock), serialized);
const production = new UrimClient({
  ...clientOptions,
  hookIds,
  mode: ClientMode.Prod,
  registrations: [{ definition, lock: lock.lock }],
});
rule.atLeast = 1_000;
assert.equal(production.emit(definition).hash, emitted.hash);
const ticket = { text: "I was charged twice." };
const plan = production.explain(definition, ticket, { routingContext: { site: { callsPerMinute: 612 } } });
assert.ok(plan.ok);
assert.equal(plan.routing?.ruleId, rule.id);
assert.equal(plan.steps[0]?.tier, tierId);
assert.equal(sends, 0);
const result = await production.decide(definition, ticket, {
  routingContext: { site: { callsPerMinute: 499 } },
});
assert.ok(result.ok, JSON.stringify(result.error));
assert.equal(sends, 1);
assert.equal(result.attempts.length, 1);
const team = result.envelope.outcomes[0];
assert.ok(team?.status === OutcomeStatus.Answered && team.answer.kind === QuestionKind.Choice);
assert.equal(team.answer.selectedOptionId, "billing");
assert.equal(JSON.stringify(FailureReason.ProviderUnavailable), '"provider_unavailable"');
assert.ok(readDecisionEnvelope(JSON.parse(JSON.stringify(result.envelope))).ok);
const target = routing.targets[0]!;
const held = new UrimClient({
  ...clientOptions,
  routing: {
    targets: [{ ...target, capability: { ...target.capability, support: CapabilitySupport.Unknown } }],
  },
});
const denied = await held.decide(definition, ticket);
assert.equal(denied.error?.type, ErrorCode.InvalidDefinition);
assert.equal(sends, 1);
console.log(team.answer.selectedOptionId, result.attempts.length);

// The declared input type reaches the external consumer.
const wrongInput = () => {
  // @ts-expect-error Ticket.text is a string.
  return client.decide(definition, { text: 3 });
};
void wrongInput;

if (false) {
  // @ts-expect-error The execution lock exposes only the canonical hook identity type.
  type RetiredHookIds = import("@voidal-ubiety/urim").HookIdsV2;
  void (undefined as RetiredHookIds | undefined);
}

assert.equal("builder" in RoutingPolicy, false);
