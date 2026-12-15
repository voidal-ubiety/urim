import { DecisionFlow, type FlowPlan, type FlowResult } from "./decision-flow.ts";
import type { Question } from "./question.ts";
import { httpAdapter } from "./adapters/index.ts";
import {
  createPolicyRuntime,
  type DecisionAdapter,
  type PolicyClientOptions,
  type OrderedDecideOptions,
} from "./execution.ts";
import { defineResolvedDecision, type ResolvedDefinition, type OrderedDefinition } from "./decision-definition.ts";
import { DESCRIPTORS, ORDERED_HTTP_PROVIDERS } from "./descriptors.ts";
import { tier } from "./define.ts";
import { ErrorCode, invalidDefinition, UrimError } from "./errors.ts";
import type { ExecutionLock } from "./execution-lock.ts";
import type { QuestionType } from "./types.ts";
import type { DecisionTelemetry, ObserveDecision } from "./decision-observer.ts";
import type { DecisionResult, ExecutionPlan } from "./decision-types.ts";
import { isRecord } from "./camps/shared.ts";
import { RoutingPolicy } from "./routing-policy.ts";
import { isJsonValue } from "./validation.ts";
import { ClientMode } from "./vocabulary.ts";

export type UrimClientOptions = Omit<PolicyClientOptions, "adapters" | "registrations"> & {
  readonly routing: RoutingPolicy;
  readonly telemetry?: DecisionTelemetry;
  readonly adapters?: PolicyClientOptions["adapters"];
  readonly registrations?: readonly {
    readonly definition: OrderedDefinition<any>;
    readonly lock: ExecutionLock;
  }[];
};

const questionTypes: Record<Question["kind"], QuestionType> = {
  binary: "noul",
  choice: "choice",
  ordinal: "score",
};

export function defaultOrderedAdapters(): DecisionAdapter[] {
  return ORDERED_HTTP_PROVIDERS.map((provider) => httpAdapter(DESCRIPTORS[provider]!));
}

export function bindOrderedDefinition<I>(
  definition: OrderedDefinition<I>,
  routing: RoutingPolicy,
): ResolvedDefinition<I> {
  const tiers = definition.tiers.map((entry) => {
    if ("id" in entry) return entry;
    const prefix = `${entry.provider}/${entry.model}@`;
    if (!Array.isArray(routing.targets)) {
      throw invalidDefinition([
        { path: "routing.targets", message: "Expected an array of routing targets" },
      ]);
    }
    const matches = routing.targets.filter(
      (target) =>
        target?.capability?.provider === entry.provider &&
        typeof target.tierId === "string" &&
        target.tierId.startsWith(prefix) &&
        !target.tierId.slice(prefix.length).includes("@"),
    );
    const target = matches[0];
    if (
      matches.length !== 1 ||
      target?.capability == null ||
      !Array.isArray(target.capability.questionKinds)
    ) {
      throw invalidDefinition([
        {
          path: "tiers",
          message: `Expected one scoped routing target for ${entry.provider}/${entry.model}`,
        },
      ]);
    }
    return tier({
      provider: entry.provider,
      model: entry.model,
      version: target.tierId.slice(prefix.length),
      camp: target.capability.family,
      questionTypes: target.capability.questionKinds.map((kind: Question["kind"]) => questionTypes[kind]),
    });
  });
  return defineResolvedDecision({ ...definition, tiers });
}

function invalidContext(context: unknown) {
  return context !== undefined && (!isRecord(context) || !isJsonValue(context));
}

const contextError = {
  type: ErrorCode.InvalidInput,
  message: "routingContext must be a JSON object",
} as const;

export class UrimClient {
  readonly #routing: RoutingPolicy;
  readonly #telemetry: DecisionTelemetry | undefined;
  readonly #production: boolean;
  readonly #runtime: ReturnType<typeof createPolicyRuntime>;
  readonly #registered = new WeakMap<OrderedDefinition<any>, ResolvedDefinition<any>>();

  constructor({ routing, telemetry, adapters, registrations, ...deps }: UrimClientOptions) {
    this.#telemetry = telemetry;
    this.#routing = RoutingPolicy.fromJSON(routing);
    this.#production = deps.mode === ClientMode.Prod;
    this.#runtime = createPolicyRuntime({
      ...deps,
      adapters: adapters ?? defaultOrderedAdapters(),
      registrations: (registrations ?? []).map(({ definition, lock }) => {
        const bound = this.#bind(definition);
        this.#registered.set(definition, bound);
        return {
          definition: bound,
          policy: this.#routing,
          lock,
        };
      }),
    });
  }

  #bind<I>(definition: OrderedDefinition<I> | DecisionFlow<I, string>): ResolvedDefinition<I> {
    if (definition instanceof DecisionFlow) {
      if (this.#production) {
        throw new UrimError(
          ErrorCode.LockViolation,
          "production decision flows require graph-bound execution locks",
        );
      }
      if (this.#routing.acceptance === "partial") {
        throw invalidDefinition([
          { path: "routing.acceptance", message: "decision flows require strict group acceptance" },
        ]);
      }
      definition = definition.definition;
    }

    const registered = this.#registered.get(definition);
    if (registered !== undefined) return registered;
    return bindOrderedDefinition(definition, this.#routing);
  }

  emit<I>(definition: OrderedDefinition<I>) {
    if (definition instanceof DecisionFlow)
      throw new UrimError(ErrorCode.LockViolation, "flow execution locks are unavailable");
    return this.#runtime.client.emit(this.#bind(definition), this.#routing);
  }

  explain<I, D extends string>(
    flow: DecisionFlow<I, D>,
    input: NoInfer<I>,
    options?: Pick<OrderedDecideOptions, "deadlineMs" | "routingContext">,
  ): FlowPlan;
  explain<I>(
    definition: OrderedDefinition<I>,
    input: NoInfer<I>,
    options?: Pick<OrderedDecideOptions, "deadlineMs" | "routingContext">,
  ): ExecutionPlan;
  explain<I>(
    definition: OrderedDefinition<I> | DecisionFlow<I, string>,
    input: NoInfer<I>,
    options?: Pick<OrderedDecideOptions, "deadlineMs" | "routingContext">,
  ): ExecutionPlan | FlowPlan {
    if (invalidContext(options?.routingContext)) return { ok: false, error: { ...contextError } };
    try {
      const flow = definition instanceof DecisionFlow ? definition : undefined;
      const bound = this.#bind(definition);
      const plan = this.#runtime.client.explain(
        bound,
        input,
        this.#routing,
        options,
        flow?.requiredNativeConfidence,
      );
      return flow !== undefined && plan.ok ? { ...plan, packedQuestionIds: flow.packedQuestionIds } : plan;
    } catch (error) {
      if (!(error instanceof UrimError)) throw error;
      return { ok: false, error: { type: error.type, message: error.message } };
    }
  }

  decide<I, D extends string>(
    flow: DecisionFlow<I, D>,
    input: NoInfer<I>,
    options?: OrderedDecideOptions,
  ): Promise<FlowResult<D>>;
  decide<I>(
    definition: OrderedDefinition<I>,
    input: NoInfer<I>,
    options?: OrderedDecideOptions,
  ): Promise<DecisionResult>;
  async decide<I>(
    definition: OrderedDefinition<I> | DecisionFlow<I, string>,
    input: NoInfer<I>,
    options?: OrderedDecideOptions,
  ): Promise<DecisionResult | FlowResult<string>> {
    if (this.#telemetry === undefined) return this.#decide(definition, input, options);
    return this.#telemetry.run((observe) => this.#decide(definition, input, options, observe));
  }

  async #decide<I>(
    definition: OrderedDefinition<I> | DecisionFlow<I, string>,
    input: I,
    { routingContext, ...options }: OrderedDecideOptions = {},
    observe?: ObserveDecision,
  ): Promise<DecisionResult | FlowResult<string>> {
    if (invalidContext(routingContext)) {
      return this.#runtime.settle({
        ok: false,
        envelope: null,
        attempts: [],
        error: { ...contextError },
      });
    }
    let bound: ResolvedDefinition<I>;
    try {
      bound = this.#bind(definition);
    } catch (error) {
      if (!(error instanceof UrimError)) throw error;
      return this.#runtime.settle({
        ok: false,
        envelope: null,
        attempts: [],
        error: { type: error.type, message: error.message },
      });
    }
    const flow = definition instanceof DecisionFlow ? definition : undefined;
    const result = await this.#runtime.decide(
      bound,
      input,
      this.#routing,
      {
        ...options,
        ...(routingContext === undefined ? {} : { routingContext }),
      },
      flow?.requiredNativeConfidence,
      observe,
    );
    return flow === undefined ? result : flow.resolve(result);
  }

  flush(): Promise<void> {
    return this.#runtime.client.flush();
  }
}
