import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  CapabilityProfileVersion,
  CapabilitySupport,
  ClientMode,
  ErrorCode,
  FailureReason,
  FlowBranch,
  NativeCamp,
  Provider,
  QuestionKind,
  RequestAdapterRevision,
  UrimClient,
  defineDecision,
  defineDecisionFlow,
  createExecutionLock,
  parseExecutionLock,
  readAnswer,
  serializeExecutionLock,
  type ChoiceQuestion,
  type HookIds,
  type RoutingPolicy,
  type RoutingTarget,
  type SchemaAdapter,
  type SettledDecision,
  type UrimClientOptions,
} from "@voidal-ubiety/urim";

enum TicketKind {
  Payment = "payment",
  Refund = "refund",
  Other = "other",
}
enum CardStatus {
  ReportedStolen = "reported_stolen",
  NoReport = "no_report",
}
enum Destination {
  Original = "original",
  Changed = "changed",
  Unspecified = "unspecified",
  StoreCredit = "store_credit",
}
type OriginalDestination = Exclude<Destination, Destination.StoreCredit>;
enum Disposition {
  Billing = "billing",
  Fraud = "fraud",
  ManualReview = "manual_review",
  GeneralSupport = "general_support",
}

type Ticket = { text: string };
type Target = { model: string; endpoint: string };
const fixture: {
  contract: string;
  ticket: Ticket;
  questions: Record<string, { instructions: string; options: Record<string, string> }>;
  targets: { jev: Target; openai: Target };
} = JSON.parse(readFileSync(new URL("./refund.json", import.meta.url), "utf8"));

const questionIds = ["ticket_kind", "card_status", "refund_destination"] as const;
function question<Answer extends string>(
  id: (typeof questionIds)[number],
  choices: readonly Answer[],
): ChoiceQuestion<Answer> {
  const spec = fixture.questions[id];
  assert.ok(spec);
  return {
    id,
    kind: QuestionKind.Choice,
    instructions: spec.instructions,
    options: choices.map((optionId) => {
      const description = spec.options[optionId];
      assert.ok(description);
      return { id: optionId, description };
    }),
  };
}

const kind = question("ticket_kind", Object.values(TicketKind));
const card = question("card_status", Object.values(CardStatus));
const destination = question(
  "refund_destination",
  Object.values(Destination).filter(
    (value): value is OriginalDestination => value !== Destination.StoreCredit,
  ),
);

const destinationBranch = new FlowBranch<OriginalDestination, Disposition>({
  question: destination,
  cases: {
    [Destination.Original]: Disposition.Billing,
    [Destination.Changed]: Disposition.ManualReview,
    [Destination.Unspecified]: Disposition.ManualReview,
  },
});
function startWith<Answer extends string>(shared: FlowBranch<Answer, Disposition>) {
  const cardBranch = new FlowBranch<CardStatus, Disposition>({
    question: card,
    cases: { [CardStatus.ReportedStolen]: Disposition.Fraud, [CardStatus.NoReport]: shared },
  });
  return new FlowBranch<TicketKind, Disposition>({
    question: kind,
    cases: {
      [TicketKind.Payment]: cardBranch,
      [TicketKind.Refund]: shared,
      [TicketKind.Other]: Disposition.GeneralSupport,
    },
  });
}
const start = startWith(destinationBranch);

const input: SchemaAdapter<Ticket> = {
  parse: (value) =>
    typeof value === "object" && value !== null && "text" in value && typeof value.text === "string"
      ? { ok: true, value: { text: value.text } }
      : { ok: false, issues: [{ path: "text", message: "Expected ticket text" }] },
  toJSONSchema: () => ({
    type: "object",
    required: ["text"],
    properties: { text: { type: "string" } },
  }),
};
const tiers = [
  { provider: Provider.TypeSafe, model: fixture.targets.jev.model },
  { provider: Provider.OpenAI, model: fixture.targets.openai.model },
];
const spec = {
  contract: fixture.contract,
  input,
  tiers,
  start,
};
const flow = defineDecisionFlow(spec);
const ordinary = defineDecision({
  contract: "support.ticket-kind",
  input,
  tiers,
  questions: [kind],
});

function target(
  provider: string,
  family: (typeof NativeCamp)[keyof typeof NativeCamp],
  { model, endpoint }: Target,
  maxQuestions: number,
  nativeChoiceConfidence?: boolean,
): RoutingTarget {
  return {
    tierId: `${provider}/${model}@flow-demo`,
    endpoint,
    capability: {
      id: `demo-${provider}`,
      revision: "1",
      profile: CapabilityProfileVersion.Poc1,
      adapterRevision: RequestAdapterRevision.Request1,
      provider,
      family,
      model,
      endpoint,
      apiVersion: null,
      featureHeaders: {},
      support: CapabilitySupport.Supported,
      questionKinds: [QuestionKind.Choice],
      ...(nativeChoiceConfidence === undefined ? {} : { nativeChoiceConfidence }),
      maxQuestions,
      maxChoiceOptions: 4,
      maxOrdinalLevels: null,
      sources: ["https://example.invalid/offline-flow-fixture"],
    },
  };
}

const refundPath = [
  { questionId: "ticket_kind", selectedOptionId: TicketKind.Refund },
  { questionId: "refund_destination", selectedOptionId: Destination.Changed },
];
const paymentPath = [
  { questionId: "ticket_kind", selectedOptionId: TicketKind.Payment },
  { questionId: "card_status", selectedOptionId: CardStatus.NoReport },
  { questionId: "refund_destination", selectedOptionId: Destination.Original },
];
type Case = {
  name: string;
  status: 200 | 401 | 503;
  sends: readonly string[];
  verdict?: Disposition;
  path?: readonly { questionId: string; selectedOptionId: string }[];
  initial?: string;
  cardSelected?: string;
  selected?: string | (() => string);
  primaryLimit?: number;
  backupLimit?: number;
  target?: "openai" | "jev";
  evidence?: boolean;
  allowSkip?: boolean;
  malformed?: "missing_confidence" | "missing_answer" | "repeated_answer" | "misbound_answer";
  backupStatus?: 503;
  soleJev?: boolean;
  preferJev?: boolean;
};

const rows: readonly Case[] = [
  {
    name: "refund, changed",
    status: 200,
    sends: [Provider.TypeSafe],
    verdict: Disposition.ManualReview,
    path: refundPath,
  },
  {
    name: "payment reaches shared node",
    status: 200,
    sends: [Provider.TypeSafe],
    initial: TicketKind.Payment,
    selected: Destination.Original,
    verdict: Disposition.Billing,
    path: paymentPath,
  },
  {
    name: "whole group on 503",
    status: 503,
    sends: [Provider.TypeSafe, Provider.OpenAI],
    verdict: Disposition.ManualReview,
    path: refundPath,
  },
  {
    name: "terminal 401",
    status: 401,
    sends: [Provider.TypeSafe],
  },
  {
    name: "skip incapable primary",
    status: 200,
    sends: [Provider.OpenAI],
    primaryLimit: 2,
    verdict: Disposition.ManualReview,
    path: refundPath,
  },
  {
    name: "no capable target",
    status: 200,
    sends: [],
    primaryLimit: 2,
    backupLimit: 2,
  },
  {
    name: "unrecognized destination",
    status: 200,
    sends: [Provider.TypeSafe],
    selected: "unrecognized",
  },
];

function makeClient(
  row: Case,
  ids: readonly string[],
  sends: string[],
  observe: (primary: boolean, body: string) => void = () => {},
  ticket = fixture.ticket,
  now?: () => number,
  runtime: Pick<UrimClientOptions, "mode" | "hookIds" | "registrations" | "onSettled"> = {},
): UrimClient {
  const jev = target(
    Provider.TypeSafe,
    NativeCamp.Systemone,
    fixture.targets.jev,
    row.primaryLimit ?? 3,
    row.evidence ? false : undefined,
  );
  const backup = target(
    Provider.OpenAI,
    NativeCamp.Decisions,
    fixture.targets.openai,
    row.backupLimit ?? 3,
    row.evidence ? true : undefined,
  );
  const routing = {
    targets: row.soleJev ? [jev] : [jev, backup],
    skipUnsupported: row.allowSkip ?? true,
    ...(row.evidence || row.preferJev
      ? {
          selection: {
            rules:
              row.target === "openai"
                ? []
                : [
                    {
                      id: "prefer_jev",
                      field: "load",
                      atLeast: 1,
                      tierId: jev.tierId,
                    },
                  ],
            otherwise: backup.tierId,
            onFailure: [],
          },
        }
      : row.primaryLimit === undefined
        ? {
            selection: {
              rules: [],
              otherwise: row.target === "openai" ? backup.tierId : jev.tierId,
              onFailure: [{ reason: FailureReason.ProviderUnavailable, tierId: backup.tierId }],
            },
          }
        : { on: [FailureReason.ProviderUnavailable] }),
  } satisfies RoutingPolicy;
  const chosen: Readonly<Record<string, string | (() => string)>> = {
    ticket_kind: row.initial ?? TicketKind.Refund,
    card_status: row.cardSelected ?? CardStatus.NoReport,
    refund_destination: row.selected ?? Destination.Changed,
  };
  return new UrimClient({
    ...runtime,
    routing,
    ...(now === undefined ? {} : { now }),
    credentials: { [Provider.TypeSafe]: "offline", [Provider.OpenAI]: "offline" },
    fetch: async (url, init) => {
      const primary = String(url) === jev.endpoint;
      assert.ok(primary || String(url) === backup.endpoint, "unexpected endpoint");
      sends.push(primary ? Provider.TypeSafe : Provider.OpenAI);
      const body = String(init?.body);
      observe(primary, body);
      const request = JSON.parse(body);
      assert.deepEqual(
        primary ? Object.keys(request.questions) : request.questions.map((q: { name: string }) => q.name),
        ids,
      );
      assert.deepEqual(primary ? request.state : request.input[0].content[0].data, ticket);
      const status = primary ? row.status : (row.backupStatus ?? 200);
      if (status === 401) return Response.json({}, { status });

      const answers = ids.map((id) => {
        const spec = fixture.questions[id];
        const selected = status === 503 && id === "refund_destination" ? Destination.Original : chosen[id];
        const choice = typeof selected === "function" ? selected() : selected;
        assert.ok(spec && choice);
        const wireQuestion = primary
          ? request.questions[id]
          : request.questions.find((q: { name: string }) => q.name === id);
        const options: string[] = primary
          ? Object.keys(wireQuestion.criteria)
          : wireQuestion.choices.map((option: { value: string }) => option.value);
        const probabilities = options.map((value) => ({
          value,
          probability: value === choice ? 0.8 : 0.2 / (options.length - 1),
        }));
        const answer = {
          type: QuestionKind.Choice,
          choice,
          ...(row.malformed === "missing_confidence" && id === "refund_destination"
            ? {}
            : { confidence: 0.8 }),
        };
        return primary
          ? {
              ...answer,
              probabilities: Object.fromEntries(probabilities.map((p) => [p.value, p.probability])),
            }
          : {
              ...answer,
              name: id,
              probabilities,
            };
      });
      let names = [...ids];
      if (row.malformed === "missing_answer" && status === 200) {
        names = names.filter((id) => id !== "refund_destination");
        answers.pop();
      }
      if (row.malformed === "repeated_answer" && !primary) answers.push(answers.at(-1)!);
      if (row.malformed === "misbound_answer" && !primary) {
        answers[answers.length - 1] = { ...answers.at(-1)!, name: "other_question" };
      }
      return Response.json(
        {
          model: primary ? "jev-1.14.0" : fixture.targets.openai.model,
          answers: primary ? Object.fromEntries(names.map((id, index) => [id, answers[index]])) : answers,
          usage: { input_tokens: 8, output_tokens: 0 },
        },
        { status },
      );
    },
  });
}

if (!process.argv.includes("--option-change")) {
  // These tests emulate malformed external declarations at the validation boundary.
  assert.throws(
    () =>
      defineDecisionFlow({
        ...spec,
        start: new FlowBranch({
          question: destination,
          cases: JSON.parse('{"original":"billing"}'),
        }),
      }),
    { type: ErrorCode.InvalidDefinition },
  );

  const cyclic = Object.create(FlowBranch.prototype);
  Object.defineProperties(cyclic, {
    question: { value: kind },
    cases: {
      value: {
        [TicketKind.Payment]: cyclic,
        [TicketKind.Refund]: destinationBranch,
        [TicketKind.Other]: Disposition.GeneralSupport,
      },
    },
  });
  assert.throws(() => defineDecisionFlow({ ...spec, start: cyclic }), { type: ErrorCode.InvalidDefinition });
}

async function optionChange(): Promise<void> {
  const storeCredit = Destination.StoreCredit;
  const edited = {
    ...destination,
    options: [...destination.options, { id: storeCredit, description: "Explicitly to store credit." }],
  };
  const updatedBranch = new FlowBranch<Destination, Disposition>({
    question: edited,
    cases: { ...destinationBranch.cases, [storeCredit]: Disposition.ManualReview },
  });
  const updated = defineDecisionFlow({ ...spec, start: startWith(updatedBranch) });
  const ticket = { text: "Please refund this invoice as store credit." };
  for (const target of ["jev", "openai"] as const) {
    if (
      process.argv.some((arg) => arg.startsWith("--target=")) &&
      !process.argv.includes(`--target=${target}`)
    )
      continue;
    const sends: string[] = [];
    const options: string[][] = [];
    const hashes: string[] = [];
    const client = makeClient(
      {
        name: target,
        status: 200,
        sends: [],
        selected: () => (options.length === 3 ? Destination.Changed : storeCredit),
        target,
      },
      questionIds,
      sends,
      (primary, body) => {
        const request = JSON.parse(body);
        hashes.push(createHash("sha256").update(body).digest("hex"));
        options.push(
          primary
            ? Object.keys(request.questions.refund_destination.criteria)
            : request.questions[2].choices.map((option: { value: string }) => option.value),
        );
      },
      ticket,
    );
    const success = await client.decide(updated, ticket);
    const rejected = await client.decide(flow, ticket);
    const recovered = await client.decide(flow, ticket);
    const repeated = await client.decide(updated, ticket);
    const original = ["original", "changed", "unspecified"];
    const extended = [...original, storeCredit];
    assert.deepEqual(options, [extended, original, original, extended]);
    const provider = target === "jev" ? Provider.TypeSafe : Provider.OpenAI;
    assert.deepEqual(sends, [provider, provider, provider, provider]);
    const [extendedHash, originalHash] =
      target === "jev"
        ? [
            "d968eece55fe2e652cf1ad9d8e946b7c434869b9183d113860b61f9b4f50428a",
            "6d30f148f851883d4f35cf8f038ab6267c00cd6aa4bdd5eaf5bfbdc6af3d2e23",
          ]
        : [
            "c7aac0825fbc4c9c2b96898d08bcf9535038fb69a9f9c63896a9cf9768491349",
            "a93d5f0d2d180ead968497de95339b7f551c49110afec27555a7734bce23fdb5",
          ];
    assert.deepEqual(hashes, [extendedHash, originalHash, originalHash, extendedHash]);
    assert.ok(success.ok && recovered.ok && repeated.ok);
    assert.ok(!rejected.ok && rejected.error.type === ErrorCode.NonconformantResponse);
    assert.equal(
      success.disposition,
      Disposition.ManualReview,
      `${target} did not resolve the authored disposition`,
    );
    assert.equal(recovered.disposition, Disposition.ManualReview);
    assert.equal(repeated.disposition, Disposition.ManualReview);
    assert.deepEqual(success.path.at(-1), {
      questionId: "refund_destination",
      selectedOptionId: storeCredit,
    });
    assert.equal(recovered.path.at(-1)?.selectedOptionId, Destination.Changed);
    assert.equal(repeated.path.at(-1)?.selectedOptionId, storeCredit);
    console.log(`${target}: extended→original reject→original accept→extended; one send each`);
  }
}

async function evidenceChecks(): Promise<void> {
  const required = defineDecisionFlow({ ...spec, requiredNativeConfidence: [destination.id] });
  const context = { routingContext: { load: 1 } };
  for (const [name, needsConfidence, allowSkip, malformed, expected] of [
    ["label only", false, true, undefined, [Provider.TypeSafe]],
    ["required, skip", true, true, undefined, [Provider.OpenAI]],
    ["required, stop", true, false, undefined, []],
    ["required confidence absent in reply", true, true, "missing_confidence", [Provider.OpenAI]],
  ] as const) {
    const sends: string[] = [];
    const client = makeClient(
      {
        name,
        status: 200,
        sends: [],
        evidence: true,
        allowSkip,
        ...(malformed === undefined ? {} : { malformed }),
      },
      questionIds,
      sends,
    );
    const definition = needsConfidence ? required : flow;
    const plan = client.explain(definition, fixture.ticket, context);
    assert.deepEqual(sends, [], name);
    const result = await client.decide(definition, fixture.ticket, context);
    console.log(`${name}: ${sends.join(",") || "zero sends"}`);
    assert.deepEqual(sends, expected, name);
    if (malformed !== undefined) {
      assert.ok(!result.ok && result.error.type === ErrorCode.NonconformantResponse);
    } else if (expected.length === 0) {
      assert.ok(!plan.ok && !result.ok);
      assert.match(plan.error.message, /native confidence.*refund_destination/);
      assert.equal(result.error.type, ErrorCode.InvalidDefinition);
    } else {
      assert.ok(plan.ok && result.ok);
      assert.equal(result.disposition, Disposition.ManualReview);
      if (needsConfidence) {
        assert.deepEqual(
          plan.routing?.skipped.map((skip) => skip.tierId),
          ["typesafe/jev-latest@flow-demo"],
        );
        const answer = result.envelope.outcomes.at(-1);
        assert.ok(answer?.status === "answered" && answer.answer.confidence.nativeValue === 0.8);
      }
    }
  }
}

async function fallbackChecks(): Promise<void> {
  const received: string[] = [];
  const context = { deadlineMs: 100 };
  for (const target of ["openai", "jev"] as const) {
    let elapsed = 0;
    const sends: string[] = [];
    const client = makeClient(
      {
        name: target,
        status: 503,
        sends: [],
        target,
      },
      questionIds,
      sends,
      (primary, body) => {
        if (primary) elapsed = 40;
        else received.push(body);
      },
      fixture.ticket,
      () => 1_750_000_000_000 + elapsed,
    );
    const result = await client.decide(flow, fixture.ticket, context);
    assert.ok(result.ok && result.disposition === Disposition.ManualReview);
    assert.equal(result.envelope.tier.provider, Provider.OpenAI);
    assert.deepEqual(sends, target === "openai" ? [Provider.OpenAI] : [Provider.TypeSafe, Provider.OpenAI]);
    assert.equal(result.attempts.at(-1)?.timing?.effectiveTimeoutMs, target === "openai" ? 100 : 60);
  }
  assert.equal(received[0], received[1], "OpenAI direct and fallback must have identical native bytes");
  assert.equal(
    createHash("sha256").update(received[0]!).digest("hex"),
    "1333523eb2efa463be06cc4f64dda9d25498d3f95d7834b869cef4f48ca53a89",
  );
  console.log("direct OpenAI 1, Jev→OpenAI 2, identical OpenAI bytes, remaining 60 ms");

  for (const [name, status, target, malformed, elapsed, expected, error] of [
    ["no splicing after 503", 503, "jev", "missing_answer", 40, 2, ErrorCode.NonconformantResponse],
    ["repeated named answer", 200, "openai", "repeated_answer", 0, 1, ErrorCode.NonconformantResponse],
    ["misbound named answer", 200, "openai", "misbound_answer", 0, 1, ErrorCode.NonconformantResponse],
    ["deadline exhausted", 503, "jev", undefined, 100, 1, ErrorCode.Timeout],
    ["terminal auth", 401, "jev", undefined, 0, 1, ErrorCode.Auth],
  ] as const) {
    const sends: string[] = [];
    let clock = 0;
    const client = makeClient(
      {
        name,
        status,
        sends: [],
        target,
        ...(malformed === undefined ? {} : { malformed }),
      },
      questionIds,
      sends,
      (primary) => {
        if (primary) clock = elapsed;
      },
      fixture.ticket,
      () => 1_750_000_000_000 + clock,
    );
    const result = await client.decide(flow, fixture.ticket, context);
    assert.equal(sends.length, expected, name);
    assert.ok(!result.ok, name);
    assert.equal(result.error.type, error, name);
    assert.equal(result.envelope, null, name);
  }
}

async function identityCheck(): Promise<void> {
  const edited = new FlowBranch<OriginalDestination, Disposition>({
    question: destination,
    cases: { ...destinationBranch.cases, [Destination.Original]: Disposition.GeneralSupport },
  });
  const changedDisposition = defineDecisionFlow({ ...spec, start: startWith(edited) });
  const row: Case = {
    name: "terminal identity",
    status: 200,
    sends: [],
    selected: Destination.Original,
  };
  const sends: string[] = [],
    bodies: string[] = [];
  const hookIds: HookIds = {
    input: "refund-input-fixture",
    transport: "refund-transport-fixture",
    clock: "refund-clock-fixture",
    onSettled: "refund-settlement-fixture",
  };
  const now = () => 1_750_000_000_000;
  const client = makeClient(row, questionIds, sends, (_, body) => bodies.push(body), fixture.ticket, now, {
    hookIds,
    onSettled: () => {},
  });
  assert.throws(() => Reflect.apply(client.emit, client, [flow]), { type: ErrorCode.LockViolation });
  assert.deepEqual(sends, []);
  const original = await client.decide(flow, fixture.ticket);
  const editedResult = await client.decide(changedDisposition, fixture.ticket);
  assert.ok(original.ok && editedResult.ok);
  assert.equal(original.disposition, Disposition.Billing);
  assert.equal(editedResult.disposition, Disposition.GeneralSupport);
  assert.deepEqual(sends, [Provider.TypeSafe, Provider.TypeSafe]);
  assert.equal(bodies[0], bodies[1]);

  const serialized = serializeExecutionLock(createExecutionLock(client.emit(flow.definition)));
  assert.equal(
    serializeExecutionLock(createExecutionLock(client.emit(changedDisposition.definition))),
    serialized,
  );
  const lock = parseExecutionLock(JSON.parse(serialized));
  assert.ok(lock.ok);
  assert.equal(serializeExecutionLock(lock.lock), serialized);
  const observations = [];
  for (const [name, candidate] of [
    ["edited", changedDisposition],
    ["unchanged", flow],
  ] as const) {
    const productionSends: string[] = [],
      productionBodies: string[] = [],
      settled: SettledDecision[] = [];
    const prod = makeClient(
      row,
      questionIds,
      productionSends,
      (_, body) => productionBodies.push(body),
      fixture.ticket,
      now,
      {
        mode: ClientMode.Prod,
        hookIds,
        registrations: [{ definition: candidate.definition, lock: lock.lock }],
        onSettled: (record) => {
          settled.push(record);
        },
      },
    );
    const plan = prod.explain(candidate, fixture.ticket);
    const result = await prod.decide(candidate, fixture.ticket);
    await prod.flush();
    assert.equal(settled.length, 1);
    assert.equal(settled[0]?.result.ok, result.ok);
    if (!result.ok) assert.deepEqual(settled[0]?.result, result);
    const flowSends = productionSends.length;
    const flowWire = productionBodies[0];

    const ordinary = await prod.decide(candidate.definition, fixture.ticket);
    assert.ok(ordinary.ok);
    assert.equal(productionSends.length - flowSends, 1);
    assert.equal(productionBodies.at(-1), bodies[0]);
    observations.push({
      name,
      flowSends,
      flowWire,
      plan,
      result,
    });
  }
  const lockHash = createHash("sha256").update(serialized).digest("hex");
  const wireHash = createHash("sha256").update(bodies[0]!).digest("hex");
  console.log(
    `identity dev billing→general_support, 1/1 sends, identical wire ${wireHash}, ordinary lock ${lockHash}`,
  );
  for (const { name, flowSends, flowWire, plan, result } of observations) {
    const trace = `${name}: prod flow ${flowSends} sends, ${result.ok ? result.disposition : result.error.type}, ordinary prod 1 send`;
    console.log(trace + (flowWire === undefined ? "" : ` (same wire: ${flowWire === bodies[0]})`));
  }
  for (const { name, flowSends, plan, result } of observations) {
    assert.equal(flowSends, 0, `${name} production flow dispatched with an ordinary lock`);
    assert.ok(!plan.ok && plan.error.type === ErrorCode.LockViolation);
    assert.ok(!result.ok && result.error.type === ErrorCode.LockViolation);
    assert.deepEqual(result.attempts, []);
    assert.equal(result.envelope, null);
  }
}

async function oracleReplay(file: string): Promise<void> {
  const bytes = readFileSync(file);
  assert.equal(
    createHash("sha256").update(bytes).digest("hex"),
    "cfe4be1ba6fdf1b1d5101e9ce2924788211717bed112d5c6db16b2466d1821f9",
  );
  const oracle: {
    cases: readonly { id: string; scriptedReplies: Readonly<Record<string, readonly (string | null)[]>> }[];
  } = JSON.parse(bytes.toString());
  const changes: Readonly<Record<string, Partial<Case>>> = {
    unsupported_primary_skip: { primaryLimit: 2, preferJev: true },
    unsupported_none: { primaryLimit: 2, soleJev: true },
    unsupported_skip_disabled: {
      primaryLimit: 2,
      preferJev: true,
      allowSkip: false,
    },
    terminal_401: { status: 401 },
    outage_full_replay: { status: 503 },
    outage_incomplete_replacement: { status: 503, malformed: "missing_answer" },
    outage_exhausted: { status: 503, backupStatus: 503 },
    deadline_no_next_send: { status: 503 },
    missing_reached_answer: { malformed: "missing_answer" },
  };
  const invalid: Readonly<Record<string, Record<string, unknown>>> = {
    wrong_domain_edge: { ...destinationBranch.cases, [CardStatus.ReportedStolen]: Disposition.Fraud },
    missing_edge: { [Destination.Original]: Disposition.Billing },
    duplicate_question_id: {
      ...start.cases,
      [TicketKind.Refund]: new FlowBranch<OriginalDestination, Disposition>({
        question: destination,
        cases: destinationBranch.cases,
      }),
    },
    cyclic_graph: { ...start.cases },
    dependent_stage: { ...start.cases, [TicketKind.Other]: () => destinationBranch },
  };
  const outcomes = [];
  for (const { id, scriptedReplies } of oracle.cases) {
    const capture: {
      target: string;
      requestBase64: string;
      httpStatus: number;
    }[] = [];
    const defaultRecord = {
      id,
      businessDisposition: null,
      selectedPath: [],
      wireAttemptCount: 0,
      acceptedAttempt: null,
      skippedTargets: [],
      dispatchedGroups: capture,
      liveSends: 0,
    };
    const invalidCases = invalid[id];
    if (invalidCases !== undefined) {
      const isDestination = id === "wrong_domain_edge" || id === "missing_edge";
      const malformed = Object.assign(Object.create(FlowBranch.prototype), {
        question: isDestination ? destination : kind,
        cases: invalidCases,
      });
      if (id === "cyclic_graph") invalidCases[TicketKind.Other] = malformed;
      assert.throws(() => defineDecisionFlow({ ...spec, start: malformed }), {
        type: ErrorCode.InvalidDefinition,
      });
      outcomes.push({
        ...defaultRecord,
        semanticFailure: id === "dependent_stage" ? "unpackable_dependency" : "invalid_graph",
      });
      continue;
    }

    const scripted = scriptedReplies["jev"] ?? scriptedReplies["openai"] ?? [];
    const config: Case = {
      name: id,
      status: 200,
      sends: [],
      initial: scripted[0] ?? TicketKind.Refund,
      cardSelected: scripted[1] ?? CardStatus.NoReport,
      selected: scripted[2] ?? Destination.Changed,
      ...changes[id],
    };
    let elapsed = 0;
    const sends: string[] = [];
    const client = makeClient(
      config,
      questionIds,
      sends,
      (primary, body) => {
        if (primary && config.status === 503) elapsed = id === "deadline_no_next_send" ? 100 : 40;
        capture.push({
          target: primary ? "jev" : "openai",
          requestBase64: Buffer.from(body).toString("base64"),
          httpStatus: primary ? config.status : (config.backupStatus ?? 200),
        });
      },
      fixture.ticket,
      () => 1_750_000_000_000 + elapsed,
    );
    const definition = config.soleJev ? defineDecisionFlow({ ...spec, tiers: [tiers[0]!] }) : flow;
    const result = await client.decide(definition, fixture.ticket, {
      deadlineMs: 100,
      routingContext: { load: 1 },
    });
    const skipped = [
      ...(result.routing?.skipped ?? []).map((skip) => skip.tierId),
      ...result.attempts
        .filter((attempt) => attempt.outcome === "skipped_unsupported")
        .map((attempt) => attempt.tier),
    ].map((tierId) => (tierId.startsWith("typesafe/") ? "jev" : "openai"));
    const error = result.ok ? undefined : result.error;
    const semanticFailure =
      error === undefined
        ? null
        : error.type === ErrorCode.Auth
          ? "terminal_auth"
          : error.type === ErrorCode.Timeout
            ? "deadline_exhausted"
            : error.type === ErrorCode.AllTiersFailed
              ? "outage_exhausted"
              : error.type === ErrorCode.InvalidDefinition
                ? "preflight_unsupported"
                : error.type === ErrorCode.NonconformantResponse
                  ? /not answered/.test(error.message)
                    ? "incomplete_strict_group"
                    : "invalid_answer_domain"
                  : error.type;
    if (!result.ok) assert.equal(result.envelope, null, id);
    const acceptedTarget = result.ok
      ? result.envelope.tier.provider === Provider.TypeSafe
        ? "jev"
        : "openai"
      : null;
    outcomes.push({
      ...defaultRecord,
      semanticFailure,
      wireAttemptCount: capture.length,
      skippedTargets: skipped,
      acceptedAttempt:
        acceptedTarget === null ? null : capture.findIndex((send) => send.target === acceptedTarget) + 1,
      businessDisposition: result.ok ? result.disposition : null,
      selectedPath: result.ok ? result.path.map((step) => [step.questionId, step.selectedOptionId]) : [],
      nextBudgetMs: result.attempts.at(-1)?.timing?.effectiveTimeoutMs ?? null,
    });
  }
  process.stdout.write(JSON.stringify(outcomes));
}

const oracleIndex = process.argv.indexOf("--oracle");
if (oracleIndex >= 0) {
  await oracleReplay(process.argv[oracleIndex + 1]!);
} else if (process.argv.includes("--identity")) {
  await identityCheck();
} else if (process.argv.includes("--fallback")) {
  await fallbackChecks();
} else if (process.argv.includes("--evidence")) {
  await evidenceChecks();
} else {
  await optionChange();
  if (!process.argv.includes("--option-change")) {
    for (const row of rows) {
      const sends: string[] = [];
      const client = makeClient(row, questionIds, sends);
      const plan = client.explain(flow, fixture.ticket);
      if (row.sends.length > 0) {
        assert.ok(plan.ok, row.name);
        assert.deepEqual(plan.packedQuestionIds, questionIds, row.name);
      }
      assert.deepEqual(sends, [], row.name);
      const result = await client.decide(flow, fixture.ticket);
      assert.deepEqual(sends, row.sends, row.name);
      if (row.verdict === undefined) {
        assert.ok(!result.ok, row.name);
        if (row.status === 401) assert.equal(result.error.type, ErrorCode.Auth, row.name);
        continue;
      }

      assert.ok(result.ok, row.name);
      const disposition: Disposition = result.disposition;
      assert.equal(disposition, row.verdict, row.name);
      assert.deepEqual(result.path, row.path, row.name);
      assert.equal(result.envelope.tier.provider, row.sends.at(-1), row.name);
      assert.equal(result.envelope.outcomes.length, questionIds.length, row.name);
      if (row.status === 503) {
        assert.deepEqual(
          result.attempts.map((attempt) => attempt.outcome),
          [FailureReason.ProviderUnavailable, "ok"],
        );
      }
    }

    const ordinarySends: string[] = [];
    const ordinaryResult = await makeClient(rows[0]!, [kind.id], ordinarySends).decide(
      ordinary,
      fixture.ticket,
    );
    assert.ok(ordinaryResult.ok);
    assert.equal(readAnswer(ordinaryResult, kind)?.selectedOptionId, TicketKind.Refund);
    assert.deepEqual(ordinarySends, [Provider.TypeSafe]);

    console.log(`DecisionFlow: ${rows.length} scripted cases and ordinary control passed`);
  }
  if (!process.argv.includes("--option-change")) {
    await evidenceChecks();
    await fallbackChecks();
    await identityCheck();
  }
}
