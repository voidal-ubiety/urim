import type { Question } from "./question.ts";
import { httpAdapter } from "./adapters/index.ts";
import { createClientRuntimeV2, type ClientDepsV2, type DecideOptionsV2 } from "./execution.ts";
import { defineDecisionV2, type DefinitionV2, type OrderedDefinition } from "./decision-definition.ts";
import { DESCRIPTORS, ORDERED_HTTP_PROVIDERS } from "./descriptors.ts";
import { tier } from "./define.ts";
import { ErrorCode, invalidDefinition, UrimError } from "./errors.ts";
import type { ExecutionLock } from "./execution-lock.ts";
import type { QuestionType } from "./types.ts";
import type { DecisionResult, ExecutionPlan } from "./decision-types.ts";
import { isRecord } from "./camps/shared.ts";
import { RoutingPolicy } from "./routing-policy.ts";
import { jsonV2 } from "./envelope-reader.ts";

export type OrderedDecideOptions = DecideOptionsV2;
export type UrimClientOptions = Omit<ClientDepsV2, "adapters" | "registrations"> & {
  readonly routing: RoutingPolicy;
  readonly adapters?: ClientDepsV2["adapters"];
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

export class UrimClient {
  readonly #routing: RoutingPolicy;
  readonly #runtime: ReturnType<typeof createClientRuntimeV2>;
  readonly #registered = new WeakMap<OrderedDefinition<any>, DefinitionV2<any>>();

  constructor({ routing, adapters, registrations, ...deps }: UrimClientOptions) {
    this.#routing = RoutingPolicy.fromJSON(routing);
    this.#runtime = createClientRuntimeV2({
      ...deps,
      adapters: adapters ?? ORDERED_HTTP_PROVIDERS.map((provider) => httpAdapter(DESCRIPTORS[provider]!)),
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

  #bind<I>(definition: OrderedDefinition<I>): DefinitionV2<I> {
    const registered = this.#registered.get(definition);
    if (registered !== undefined) return registered;
    const tiers = definition.tiers.map((entry) => {
      if ("id" in entry) return entry;
      const prefix = `${entry.provider}/${entry.model}@`;
      if (!Array.isArray(this.#routing.targets)) {
        throw invalidDefinition([
          { path: "routing.targets", message: "Expected an array of routing targets" },
        ]);
      }
      const matches = this.#routing.targets.filter(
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
    return defineDecisionV2({ ...definition, tiers });
  }

  emit<I>(definition: OrderedDefinition<I>) {
    return this.#runtime.client.emit(this.#bind(definition), this.#routing);
  }

  explain<I>(
    definition: OrderedDefinition<I>,
    input: NoInfer<I>,
    options?: Pick<DecideOptionsV2, "deadlineMs" | "routingContext">,
  ): ExecutionPlan {
    try {
      return this.#runtime.client.explain(this.#bind(definition), input, this.#routing, options);
    } catch (error) {
      if (!(error instanceof UrimError)) throw error;
      return { ok: false, error: { type: error.type, message: error.message } };
    }
  }

  async decide<I>(
    definition: OrderedDefinition<I>,
    input: NoInfer<I>,
    { routingContext, ...options }: OrderedDecideOptions = {},
  ): Promise<DecisionResult> {
    if (routingContext !== undefined && (!isRecord(routingContext) || !jsonV2(routingContext))) {
      return this.#runtime.settle({
        ok: false,
        envelope: null,
        attempts: [],
        error: { type: ErrorCode.InvalidInput, message: "routingContext must be a JSON object" },
      });
    }
    let bound: DefinitionV2<I>;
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
    return this.#runtime.client.decide(bound, input, this.#routing, {
      ...options,
      ...(routingContext === undefined ? {} : { routingContext }),
    });
  }

  flush(): Promise<void> {
    return this.#runtime.client.flush();
  }
}
