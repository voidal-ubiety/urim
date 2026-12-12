import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";

import { context, ROOT_CONTEXT, SpanStatusCode, trace, type Tracer } from "@opentelemetry/api";
import { InMemorySpanExporter, NodeTracerProvider, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-node";
import {
  ClientMode,
  createExecutionLock,
  defineDecision,
  defineDecisionFlow,
  ErrorCode,
  FailureReason,
  FlowBranch,
  NativeCamp,
  QuestionKind,
  serializeExecutionLock,
  UrimClient,
  UrimError,
  type RoutingPolicy,
  type RoutingTarget,
} from "@voidal-ubiety/urim";

import { openTelemetry } from "@voidal-ubiety/urim/telemetry";

type Scope = {
  provider: string;
  selector: string;
  reportedModel: string;
  endpoint: string;
};
const { systemone: jev, decisions: openai } = JSON.parse(
  readFileSync(new URL("../../conformance/built-in-providers.json", import.meta.url), "utf8"),
) as { systemone: Scope; decisions: Scope };

function target(
  scope: Scope,
  family: typeof NativeCamp.Systemone | typeof NativeCamp.Decisions,
): RoutingTarget {
  const { provider, selector: model, endpoint } = scope;
  return {
    tierId: `${provider}/${model}@fixture`,
    endpoint,
    capability: {
      id: "telemetry-fixture",
      revision: "1",
      profile: "urim/poc-1",
      adapterRevision: "urim/request-1",
      provider,
      model,
      endpoint,
      family,
      apiVersion: null,
      featureHeaders: {},
      support: "supported",
      questionKinds: [QuestionKind.Binary],
      maxQuestions: 1,
      maxChoiceOptions: null,
      maxOrdinalLevels: null,
      sources: ["https://example.invalid/telemetry-fixture"],
    },
  };
}

const targets = [target(jev, NativeCamp.Systemone), target(openai, NativeCamp.Decisions)] as const;
const routing: RoutingPolicy = {
  targets,
  selection: {
    rules: [],
    otherwise: targets[0].tierId,
    onFailure: [{ reason: FailureReason.ProviderUnavailable, tierId: targets[1].tierId }],
  },
};
const definition = defineDecision({
  contract: "private-contract-marker",
  tiers: [jev, openai].map(({ provider, selector }) => ({ provider, model: selector })),
  input: {
    parse: (value): { ok: true; value: unknown } => ({ ok: true, value }),
    toJSONSchema: () => ({ type: "object" }),
  },
  questions: [
    {
      id: "flag",
      kind: QuestionKind.Binary,
      instructions: "private-question-marker",
      criteria: null,
    },
  ],
});
const credentials = { [jev.provider]: "private-key-marker", [openai.provider]: "private-key-marker" };
const recovery = "private-recovered-input";
const terminal = "private-terminal-input";

function applicationTelemetry(tracer: Tracer, activated = () => {}) {
  return openTelemetry({
    startSpan: (name) => tracer.startSpan(name),
    withSpan: (span, run) =>
      context.with(trace.setSpan(context.active(), span), () => {
        activated();
        run();
      }),
    markError: (span) => span.setStatus({ code: SpanStatusCode.ERROR }),
  });
}

async function withTracer(
  run: (tracer: Tracer, exporter: InMemorySpanExporter) => Promise<void>,
): Promise<void> {
  const exporter = new InMemorySpanExporter();
  const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  provider.register();
  try {
    await run(provider.getTracer("application"), exporter);
  } finally {
    await provider.shutdown();
    context.disable();
    trace.disable();
  }
}

test(
  "each overlapping decision owns a span under its caller and activates it for transport",
  { timeout: 5000 },
  async () => {
    await withTracer(async (tracer, exporter) => {
      const parents = [
        tracer.startSpan("parent.recovered", {}, ROOT_CONTEXT),
        tracer.startSpan("parent.terminal", {}, ROOT_CONTEXT),
      ] as const;
      const observations: {
        scenario: string;
        traceId?: string;
        spanId?: string;
        body: string;
      }[] = [];
      let release!: () => void;
      const together = new Promise<void>((resolve) => {
        release = resolve;
      });
      let jevSends = 0;
      const fetch: typeof globalThis.fetch = async (url, init) => {
        const body = String(init?.body);
        const request = JSON.parse(body);
        const jevSend = String(url) === jev.endpoint;
        const scenario: string = jevSend ? request.state.text : request.input[0].content[0].data.text;
        const active = trace.getSpan(context.active())?.spanContext();
        observations.push({
          scenario,
          ...(active && { traceId: active.traceId, spanId: active.spanId }),
          body,
        });
        if (jevSend) {
          if (++jevSends === 2) release();
          await together;
          return Response.json({}, { status: scenario === recovery ? 529 : 401 });
        }
        assert.equal(String(url), openai.endpoint);
        return Response.json({
          model: openai.reportedModel,
          answers: [
            {
              type: "predicate",
              name: "flag",
              probability: 0.9,
            },
          ],
          usage: { input_tokens: 1, output_tokens: 0 },
          raw: "private-response-marker",
        });
      };
      let activations = 0;
      const telemetry = applicationTelemetry(tracer, () => {
        activations++;
      });
      const client = new UrimClient({
        routing,
        credentials,
        fetch,
        telemetry,
      });
      const decide = (scenario: string, parent: (typeof parents)[number]) =>
        context.with(trace.setSpan(ROOT_CONTEXT, parent), async () => {
          const result = await client.decide(definition, { text: scenario });
          assert.equal(trace.getSpan(context.active()), parent);
          parent.end();
          return result;
        });
      const [recovered, rejected] = await Promise.all([
        decide(recovery, parents[0]),
        decide(terminal, parents[1]),
      ]);
      assert.equal(trace.getSpan(context.active()), undefined);
      assert.ok(recovered.ok);
      assert.deepEqual(
        recovered.attempts.map((attempt) => attempt.outcome),
        [ErrorCode.ProviderUnavailable, "ok"],
      );
      assert.ok(!rejected.ok && rejected.error.type === ErrorCode.Auth);
      assert.deepEqual(
        rejected.attempts.map((attempt) => attempt.outcome),
        [ErrorCode.Auth],
      );
      assert.equal(observations.length, 3);
      assert.equal(activations, 2, "the application activates each decision span");

      const spans = exporter.getFinishedSpans().filter((span) => span.name === "urim.decide");
      assert.equal(spans.length, 2, "one decision span per overlapping invocation");
      for (const [i, scenario] of [recovery, terminal].entries()) {
        const parent = parents[i]!.spanContext();
        const span = spans.find((candidate) => candidate.parentSpanContext?.spanId === parent.spanId);
        assert.ok(span);
        assert.equal(span.spanContext().traceId, parent.traceId);
        for (const send of observations.filter((item) => item.scenario === scenario)) {
          assert.equal(send.traceId, span.spanContext().traceId);
          assert.equal(send.spanId, span.spanContext().spanId);
        }
        assert.deepEqual(
          span.events.map((event) => event.name),
          i === 0 ? ["urim.attempt", "urim.fallback", "urim.attempt"] : ["urim.attempt"],
        );
        assert.equal(span.attributes["urim.decision.outcome"], i === 0 ? "success" : "failure");
        assert.equal(span.status.code, i === 0 ? SpanStatusCode.UNSET : SpanStatusCode.ERROR);
        assert.equal(span.attributes["error.type"], i === 0 ? undefined : "auth");
        assert.equal(span.attributes["urim.decision.recovered"], i === 0 ? true : undefined);
        const expectedAttempt = (index: number, outcome: string) => ({
          "urim.tier.index": index,
          "urim.attempt.outcome": outcome,
          "urim.attempt.adapter_entered": true,
        });
        assert.deepEqual(
          span.events.map((event) => event.attributes),
          i === 0
            ? [
                expectedAttempt(0, "provider_unavailable"),
                {
                  "urim.fallback.from_index": 0,
                  "urim.fallback.to_index": 1,
                  "urim.fallback.reason": "provider_unavailable",
                },
                expectedAttempt(1, "ok"),
              ]
            : [expectedAttempt(0, "auth")],
        );
        assert.doesNotMatch(JSON.stringify([span.attributes, span.events, span.status]), /private-/);
      }
      if (process.env.URIM_TELEMETRY_EVIDENCE) {
        const scrubbed = spans
          .map((span) => ({
            name: span.name,
            attributes: span.attributes,
            status: SpanStatusCode[span.status.code],
            events: span.events.map(({ name, attributes }) => ({ name, attributes })),
          }))
          .sort((left, right) =>
            String(left.attributes["urim.decision.outcome"]).localeCompare(
              String(right.attributes["urim.decision.outcome"]),
            ),
          );
        writeFileSync(process.env.URIM_TELEMETRY_EVIDENCE, JSON.stringify(scrubbed, null, 2) + "\n");
      }
    });
  },
);

test("a zero-send skip, early error, and cancellation each finish one span", { timeout: 5000 }, async () => {
  await withTracer(async (tracer, exporter) => {
    let sends = 0;
    let started!: () => void;
    const dispatch = new Promise<void>((resolve) => {
      started = resolve;
    });
    const fetch: typeof globalThis.fetch = (_url, init) => {
      sends++;
      started();
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("private-cancellation-marker")), {
          once: true,
        });
      });
    };
    const telemetry = applicationTelemetry(tracer);
    const single = new UrimClient({
      routing: { targets: [targets[1]], skipUnsupported: true },
      telemetry,
      credentials,
      fetch,
    });
    const incompatible = defineDecision({
      ...definition,
      tiers: [{ provider: openai.provider, model: openai.selector }],
      questions: [
        {
          id: "flag",
          kind: QuestionKind.Binary,
          instructions: "private-criteria-marker",
          criteria: { yes: "yes marker", no: "no marker" },
        },
      ],
    });
    const skipped = await single.decide(incompatible, {});
    assert.deepEqual(
      skipped.attempts.map((attempt) => attempt.outcome),
      ["skipped_unsupported"],
    );
    assert.equal(sends, 0);
    const client = new UrimClient({
      routing,
      telemetry,
      credentials,
      fetch,
    });
    const early = await client.decide(
      definition,
      {},
      { routingContext: [] as unknown as Record<string, never> },
    );
    assert.ok(!early.ok && early.error.type === ErrorCode.InvalidInput);
    const pre = await client.decide(definition, {}, { signal: AbortSignal.abort() });
    assert.ok(!pre.ok && pre.error.type === ErrorCode.Cancelled);
    assert.equal(sends, 0);

    const parent = tracer.startSpan("cancel.parent");
    const controller = new AbortController();
    await context.with(trace.setSpan(context.active(), parent), async () => {
      const pending = client.decide(definition, {}, { signal: controller.signal });
      await dispatch;
      controller.abort();
      const result = await pending;
      assert.ok(!result.ok && result.error.type === ErrorCode.Cancelled);
      assert.equal(trace.getSpan(context.active()), parent);
    });
    parent.end();
    assert.equal(sends, 1);
    const boom = new Error("private-thrown-marker");
    const exceptional = new UrimClient({
      routing,
      telemetry,
      credentials,
      fetch,
      now: () => {
        throw boom;
      },
    });
    await assert.rejects(exceptional.decide(definition, {}), (error) => error === boom);
    assert.equal(sends, 1);
    const spans = exporter.getFinishedSpans().filter((span) => span.name === "urim.decide");
    assert.equal(spans.length, 5);
    assert.deepEqual(
      spans.map((span) => span.events.map((event) => event.name)),
      [["urim.skip"], [], [], ["urim.attempt"], []],
    );
    assert.deepEqual(spans[0]?.events[0]?.attributes, {
      "urim.tier.index": 0,
      "urim.attempt.outcome": "skipped_unsupported",
      "urim.attempt.adapter_entered": false,
    });
    assert.deepEqual(
      spans.map((span) => span.attributes["urim.decision.outcome"]),
      ["failure", "failure", "cancelled", "cancelled", "failure"],
    );
    assert.equal(spans[4]?.attributes["error.type"], "unexpected_error");
    assert.equal(spans[4]?.status.message, undefined);
    assert.equal(spans[3]?.events[0]?.attributes?.["urim.attempt.outcome"], "cancelled");
    assert.equal(trace.getSpan(context.active()), undefined);
  });
});

test("tracing and observer failures preserve result, wire bytes, dispatch, and lock", async () => {
  await withTracer(async (tracer, exporter) => {
    let ends = 0;
    const broken = new Proxy(tracer, {
      get(target, key, receiver) {
        if (key !== "startSpan") return Reflect.get(target, key, receiver);
        return (...args: Parameters<Tracer["startSpan"]>) => {
          const span = target.startSpan(...args);
          span.addEvent =
            span.setAttribute =
            span.setStatus =
              () => {
                throw new Error("private-observer-marker");
              };
          const end = span.end.bind(span);
          span.end = () => {
            ends++;
            end();
            throw new Error("private-end-marker");
          };
          return span;
        };
      },
    });
    const failsAtStart = new Proxy(tracer, {
      get(target, key, receiver) {
        if (key === "startSpan")
          return () => {
            throw new Error("private-start-marker");
          };
        return Reflect.get(target, key, receiver);
      },
    });
    const observations = await Promise.all(
      [undefined, tracer, broken, failsAtStart].map(async (selected) => {
        const bodies: string[] = [];
        const fetch: typeof globalThis.fetch = async (_url, init) => {
          bodies.push(String(init?.body));
          return Response.json({
            model: jev.reportedModel,
            answers: { flag: { type: "noul", noul: 0.9 } },
            usage: { input_tokens: 1, output_tokens: 0 },
          });
        };
        const client = new UrimClient({
          routing,
          credentials,
          fetch,
          now: () => 0,
          hookIds: {
            input: "input-fixture",
            transport: "transport-fixture",
            clock: "clock-fixture",
          },
          ...(selected === undefined ? {} : { telemetry: applicationTelemetry(selected) }),
        });
        const lock = serializeExecutionLock(createExecutionLock(client.emit(definition)));
        const result = await client.decide(definition, { text: "private-equality-input" });
        assert.ok(result.ok);
        assert.equal(bodies.length, 1);
        return {
          lock,
          result,
          bodies,
        };
      }),
    );
    for (const row of observations) assert.deepEqual(row, observations[0]);
    assert.equal(ends, 1);
    assert.equal(exporter.getFinishedSpans().filter((span) => span.name === "urim.decide").length, 2);
  });
});

test("an out-of-contract adapter error code cannot put arbitrary text on a span", async () => {
  await withTracer(async (tracer, exporter) => {
    const client = new UrimClient({
      routing,
      credentials,
      telemetry: applicationTelemetry(tracer),
      adapters: [
        {
          provider: jev.provider,
          async sendCompiled() {
            throw new UrimError("private-code-marker" as never, "private-adapter-message");
          },
        },
      ],
    });
    const result = await client.decide(definition, { text: "private-test-input" });
    assert.ok(!result.ok);
    const [span] = exporter.getFinishedSpans();
    assert.ok(span);
    assert.equal(span.attributes["error.type"], "unknown_error");
    assert.equal(span.events[0]?.attributes?.["urim.attempt.outcome"], "unknown_error");
    assert.doesNotMatch(JSON.stringify([span.attributes, span.events, span.status]), /private-/);
  });
});

test("a conditional unsupported routing skip precedes the eligible dispatch", async () => {
  await withTracer(async (tracer, exporter) => {
    const conditional = {
      ...routing,
      skipUnsupported: true,
      selection: {
        otherwise: targets[0].tierId,
        onFailure: [],
        rules: [
          {
            id: "peak",
            field: "callsPerMinute",
            atLeast: 500,
            tierId: targets[1].tierId,
          },
        ],
      },
    } satisfies RoutingPolicy;
    const authored = defineDecision({
      ...definition,
      questions: [
        {
          id: "flag",
          kind: QuestionKind.Binary,
          instructions: "Check the ticket.",
          criteria: { yes: "Needs attention", no: "Routine" },
        },
      ],
    });
    let sends = 0;
    const client = new UrimClient({
      routing: conditional,
      credentials,
      telemetry: applicationTelemetry(tracer),
      fetch: async (url) => {
        assert.equal(String(url), jev.endpoint);
        sends++;
        return Response.json({
          model: jev.reportedModel,
          answers: { flag: { type: "noul", noul: 0.9 } },
          usage: { input_tokens: 1, output_tokens: 0 },
        });
      },
    });
    const result = await client.decide(authored, {}, { routingContext: { callsPerMinute: 612 } });
    assert.ok(result.ok);
    assert.equal(sends, 1);
    assert.deepEqual(result.routing?.skipped, [{ tierId: targets[1].tierId, reason: "unsupported" }]);
    assert.deepEqual(
      result.attempts.map((attempt) => attempt.outcome),
      ["ok"],
    );
    const [span] = exporter.getFinishedSpans();
    assert.ok(span);
    assert.deepEqual(
      span.events.map((event) => [event.name, event.attributes]),
      [
        [
          "urim.skip",
          {
            "urim.tier.index": 1,
            "urim.attempt.outcome": "skipped_unsupported",
            "urim.attempt.adapter_entered": false,
          },
        ],
        [
          "urim.attempt",
          {
            "urim.tier.index": 0,
            "urim.attempt.outcome": "ok",
            "urim.attempt.adapter_entered": true,
          },
        ],
      ],
    );
  });
});

test("traces whole-flow fallback and rejects a production flow before sending", async () => {
  await withTracer(async (tracer, exporter) => {
    const questionIds = ["ticket_kind", "card_status", "refund_destination"];
    const branch = (id: string, next: FlowBranch<"left" | "right", string> | string) =>
      new FlowBranch<"left" | "right", string>({
        question: {
          id,
          kind: QuestionKind.Choice,
          instructions: "Choose one",
          options: [
            { id: "left", description: "Left" },
            { id: "right", description: "Right" },
          ],
        },
        cases: { left: next, right: "billing" },
      });
    const start = branch(questionIds[0]!, branch(questionIds[1]!, branch(questionIds[2]!, "manual_review")));
    const flow = defineDecisionFlow({
      contract: "trace.flow",
      input: definition.input,
      tiers: definition.tiers,
      start,
    });
    const flowRouting: RoutingPolicy = {
      ...routing,
      targets: targets.map((target) => ({
        ...target,
        capability: {
          ...target.capability!,
          questionKinds: [QuestionKind.Choice],
          maxQuestions: 3,
          maxChoiceOptions: 2,
        },
      })),
    };
    const sends: string[] = [];
    const fetch: typeof globalThis.fetch = async (url, init) => {
      assert.equal(trace.getSpan(context.active())?.isRecording(), true);
      const primary = String(url) === jev.endpoint;
      sends.push(String(url));
      const request = JSON.parse(String(init?.body));
      assert.deepEqual(
        primary ? Object.keys(request.questions) : request.questions.map((q: { name: string }) => q.name),
        questionIds,
      );
      if (primary) return Response.json({}, { status: 503 });
      return Response.json({
        model: openai.reportedModel,
        answers: questionIds.map((name) => ({
          name,
          type: "choice",
          choice: "left",
          confidence: 0.8,
          probabilities: [
            { value: "left", probability: 0.8 },
            { value: "right", probability: 0.2 },
          ],
        })),
        usage: { input_tokens: 1, output_tokens: 0 },
      });
    };
    const opts = {
      routing: flowRouting,
      credentials,
      fetch,
      telemetry: applicationTelemetry(tracer),
      hookIds: { input: "flow-input", transport: "flow-transport" },
    };
    const dev = new UrimClient(opts);
    const lock = createExecutionLock(dev.emit(flow.definition));
    const result = await dev.decide(flow, { text: "trace fixture" });
    if (!result.ok) assert.fail(result.error.message);
    assert.equal(result.disposition, "manual_review");
    assert.deepEqual(sends, [jev.endpoint, openai.endpoint]);

    const prod = new UrimClient({
      ...opts,
      mode: ClientMode.Prod,
      registrations: [{ definition: flow.definition, lock }],
    });
    const plan = prod.explain(flow, { text: "trace fixture" });
    const rejection = await prod.decide(flow, { text: "trace fixture" });
    assert.ok(!plan.ok && plan.error.type === ErrorCode.LockViolation);
    assert.ok(!rejection.ok && rejection.error.type === ErrorCode.LockViolation);
    assert.deepEqual(rejection.attempts, []);
    assert.equal(rejection.envelope, null);
    assert.equal(sends.length, 2);
    const spans = exporter.getFinishedSpans();
    assert.equal(spans.length, 2);
    assert.deepEqual(
      spans[0]?.events.map((event) => event.name),
      ["urim.attempt", "urim.fallback", "urim.attempt"],
    );
    assert.equal(spans[0]?.attributes["urim.decision.recovered"], true);
    assert.deepEqual(spans[1]?.events, []);
    assert.equal(spans[1]?.attributes["error.type"], ErrorCode.LockViolation);
  });
});
