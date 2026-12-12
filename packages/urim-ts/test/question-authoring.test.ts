import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CapabilitySupport,
  ErrorCode,
  NativeCamp,
  OutcomeStatus,
  QuestionKind,
  UrimClient,
  defineDecision,
  readAnswer,
  type BinaryCriteria,
  type BinaryQuestion,
  type ChoiceQuestion,
  type OrdinalQuestion,
  type Question,
  type RequestV2,
  type RoutingPolicy,
} from "@voidal-ubiety/urim";
import { httpAdapter } from "@voidal-ubiety/urim/adapters";
import { FAKE_PROVIDER, FAKE_SYSTEMONE } from "./fake-systemone.ts";

const Queue = { Billing: "billing", Human: "human" } as const;
type Queue = (typeof Queue)[keyof typeof Queue];
const Level = { Low: "low", High: "high" } as const;
type Level = (typeof Level)[keyof typeof Level];
const criteria: BinaryCriteria = { yes: "Report needs review", no: "Routine" };
const binary: BinaryQuestion = {
  id: "flag",
  kind: QuestionKind.Binary,
  instructions: "Review?",
  criteria,
};
const choice: ChoiceQuestion<Queue> = {
  id: "team",
  kind: QuestionKind.Choice,
  instructions: "Choose the queue.",
  options: [
    { id: Queue.Billing, description: "Payment" },
    { id: Queue.Human, description: "Review" },
  ],
};
const ordinal: OrdinalQuestion<Level> = {
  id: "severity",
  kind: QuestionKind.Ordinal,
  instructions: "Rate the impact.",
  levels: [
    { id: Level.Low, description: "Can wait" },
    { id: Level.High, description: "Urgent" },
  ],
};
const questions: readonly Question[] = [binary, choice, ordinal];
const malformed = { ...choice, levels: ordinal.levels };
if (false) {
  // @ts-expect-error Choice rejects a levels field through structural assignment.
  const mixed: ChoiceQuestion<Queue> = malformed;
  // @ts-expect-error Ordinal requires levels; it cannot take choice options.
  const swapped: OrdinalQuestion<Queue> = { ...choice, kind: QuestionKind.Ordinal };
  void [mixed, swapped];
}

test("ordered questions return checked application choices", async () => {
  const model = "jev-latest";
  const endpoint = FAKE_SYSTEMONE.url;
  const definition = defineDecision({
    contract: "support.triage",
    tiers: [{ provider: FAKE_PROVIDER, model }],
    questions,
    input: { parse: (value) => ({ ok: true, value }), toJSONSchema: () => ({ type: "object" }) },
  });
  assert.throws(() => defineDecision({ ...definition, questions: [malformed as unknown as Question] }), {
    type: ErrorCode.InvalidDefinition,
  });
  const routing: RoutingPolicy = {
    targets: [
      {
        tierId: `${FAKE_PROVIDER}/${model}@fixture-1`,
        endpoint,
        capability: {
          id: "triage",
          revision: "1",
          profile: "urim/poc-1",
          adapterRevision: "urim/request-1",
          provider: FAKE_PROVIDER,
          model,
          endpoint,
          family: NativeCamp.Systemone,
          apiVersion: null,
          featureHeaders: {},
          support: CapabilitySupport.Supported,
          questionKinds: [QuestionKind.Binary, QuestionKind.Choice, QuestionKind.Ordinal],
          maxQuestions: 3,
          maxChoiceOptions: 2,
          maxOrdinalLevels: 2,
          sources: [endpoint],
        },
      },
    ],
  };
  const client = new UrimClient({
    routing,
    adapters: [httpAdapter(FAKE_SYSTEMONE)],
    credentials: { [FAKE_PROVIDER]: "fixture-only" },
    fetch: async (_url, request) => {
      assert.deepEqual(JSON.parse(String(request?.body)).questions.severity.criteria, ["Can wait", "Urgent"]);
      return Response.json({
        model: "jev-1.14.0",
        usage: { input_tokens: 5, output_tokens: 0 },
        answers: {
          flag: { type: "noul", noul: 0.95 },
          team: {
            type: "choice",
            choice: "billing",
            confidence: 0.9,
            probabilities: { billing: 0.9, human: 0.1 },
          },
          severity: {
            type: "score",
            score: 0.8,
            confidence: 0.9,
            legend: { 0: "Can wait", 1: "Urgent" },
            probabilities: { 0: 0.2, 1: 0.8 },
          },
        },
      });
    },
  });
  const result = await client.decide(definition, { text: "synthetic" });
  assert.ok(result.ok);
  const queue: Queue | undefined = readAnswer(result, choice)?.selectedOptionId;
  const level: Level | null | undefined = readAnswer(result, ordinal)?.selectedOptionId;
  const scoreValue: number | undefined = readAnswer(result, ordinal)?.nativeValue;
  assert.deepEqual([queue, level, scoreValue], [Queue.Billing, Level.High, 0.8]);
  assert.deepEqual(readAnswer(result, binary), { selectedOptionId: "yes", nativeValue: 0.95 });
  const withoutLevel = {
    ...result,
    envelope: {
      ...result.envelope,
      outcomes: result.envelope.outcomes.map((outcome) => {
        if (
          outcome.id !== ordinal.id ||
          outcome.status !== OutcomeStatus.Answered ||
          outcome.answer.kind !== QuestionKind.Ordinal
        )
          return outcome;
        return {
          ...outcome,
          answer: {
            ...outcome.answer,
            selectedOptionId: null,
            distribution: null,
          },
        };
      }),
    },
  };
  assert.deepEqual(readAnswer(withoutLevel, ordinal), { selectedOptionId: null, nativeValue: 0.8 });
  assert.equal(
    readAnswer(result, { ...choice, options: choice.options.filter((o) => o.id !== Queue.Billing) }),
    undefined,
  );
});

if (false) {
  const request: RequestV2 = {
    family: "systemone",
    model: "jev",
    state: {},
    // @ts-expect-error The normalized request rejects choice questions with ordinal levels.
    questions: [malformed],
    acceptance: "strict",
    captureRaw: false,
  };
  void request;
}

test("the package exposes one question authoring path", async () => {
  const load = (specifier: string) => import(specifier);
  await assert.rejects(() => load("@voidal-ubiety/urim/legacy"), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
});
