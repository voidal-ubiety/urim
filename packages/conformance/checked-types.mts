import {
  AcceptanceMode,
  AcceptanceStatus,
  Choice,
  Noul,
  Score,
  createPolicyClient,
  readAnswer,
  readBoolean,
  readEnvelope,
  type CompiledRequest,
  type DecisionAdapter,
  type DecisionRequest,
  type DecisionResult,
  type DecisionTiming,
  type PolicyBoundRegistration,
  type PolicyClient,
  type ResolvedDefinition,
  type RoutingPolicy,
  type DecisionEnvelope,
  type OrderedDecideOptions,
} from "@voidal-ubiety/urim";

const options: OrderedDecideOptions = { deadlineMs: 100 };

async function checkPolicyClient(
  adapter: DecisionAdapter,
  registration: PolicyBoundRegistration,
  compiled: CompiledRequest,
) {
  const client: PolicyClient = createPolicyClient({ adapters: [adapter], registrations: [registration] });
  const definition: ResolvedDefinition = registration.definition;
  const policy: RoutingPolicy = registration.policy;
  const request: DecisionRequest = compiled.request;
  // @ts-expect-error The normalized decision lacks the compiled wire and capability data.
  const incomplete: CompiledRequest = request;
  void incomplete;

  const result = await client.decide(definition, request.state, policy, options);
  const timing: DecisionTiming | undefined = result.attempts[0]?.timing;
  return timing?.effectiveTimeoutMs;
}
void checkPolicyClient;

const archived = readEnvelope({});
if (archived.ok) {
  const id: string = archived.envelope.tier.id;
  void id;
  // @ts-expect-error An archived tier can be missing its provider.
  archived.envelope.tier.provider.toUpperCase();
  // @ts-expect-error Historical request identifiers may be numeric.
  archived.envelope.requestIds.vendor.toUpperCase();
}

const acceptedPairs: DecisionEnvelope["acceptance"][] = [
  { mode: AcceptanceMode.Strict, status: AcceptanceStatus.Accepted },
  { mode: AcceptanceMode.Strict, status: AcceptanceStatus.Rejected },
  { mode: AcceptanceMode.Partial, status: AcceptanceStatus.Accepted },
  { mode: AcceptanceMode.Partial, status: AcceptanceStatus.Rejected },
  { mode: AcceptanceMode.Partial, status: AcceptanceStatus.Partial },
  // @ts-expect-error Strict mode cannot produce a partial result.
  { mode: AcceptanceMode.Strict, status: AcceptanceStatus.Partial },
];
void acceptedPairs;

enum Queue {
  Billing = "billing",
  Support = "support",
}

enum Level {
  Low = "low",
  High = "high",
}

function checkQuestions(result: DecisionResult) {
  const team: Choice<Queue> = Choice({
    id: "team",
    instructions: "Which team?",
    options: Object.values(Queue).map((id) => ({ id, description: id })),
  });
  const flag: Noul = Noul({ id: "urgent", instructions: "Is immediate help needed?" });
  const impact: Score<Level> = Score({
    id: "impact",
    instructions: "Rate the impact.",
    levels: Object.values(Level).map((id) => ({ id, description: id })),
  });
  const queue: Queue | undefined = readAnswer(result, team)?.selectedOptionId;
  const urgent: boolean | undefined = readBoolean(result, flag);
  const level: Level | null | undefined = readAnswer(result, impact)?.selectedOptionId;
  // @ts-expect-error An impact level cannot be used as a queue.
  const wrong: Queue | null | undefined = readAnswer(result, impact)?.selectedOptionId;
  // @ts-expect-error Only a Noul can be read as a boolean.
  readBoolean(result, team);
  // @ts-expect-error A Score needs levels, never a choice's options.
  Score({ ...team, id: "bad" });
  return [queue, urgent, level, wrong];
}
void checkQuestions;
