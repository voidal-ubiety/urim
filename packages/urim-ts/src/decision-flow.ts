import { defineOrderedDecision, type OrderedDefinition } from "./decision-definition.ts";
import type { DecisionResult, ExecutionPlan } from "./decision-types.ts";
import { ErrorCode, invalidDefinition, UrimError } from "./errors.ts";
import type { ChoiceQuestion } from "./question.ts";
import { OutcomeStatus, QuestionKind } from "./vocabulary.ts";
import { isRecord } from "./camps/shared.ts";

type Child<Disposition extends string> = FlowBranch<string, Disposition> | Disposition;

export class FlowBranch<Answer extends string, Disposition extends string> {
  readonly question: ChoiceQuestion<Answer>;
  readonly cases: Readonly<Record<Answer, Child<Disposition>>>;

  constructor({
    question,
    cases,
  }: {
    readonly question: ChoiceQuestion<Answer>;
    readonly cases: Readonly<Record<NoInfer<Answer>, Child<Disposition>>>;
  }) {
    this.question = question;
    this.cases = cases;
  }
}

export type FlowStep = { readonly questionId: string; readonly selectedOptionId: string };
export type FlowResult<Disposition extends string> =
  | (Extract<DecisionResult, { ok: true }> & {
      readonly disposition: Disposition;
      readonly path: readonly FlowStep[];
    })
  | Extract<DecisionResult, { ok: false }>;
export type FlowPlan =
  | (Extract<ExecutionPlan, { ok: true }> & { readonly packedQuestionIds: readonly string[] })
  | Extract<ExecutionPlan, { ok: false }>;

type FlowSpec<Input, D extends string> = Omit<OrderedDefinition<Input>, "questions" | "prepare"> & {
  readonly start: FlowBranch<string, D>;
  readonly requiredNativeConfidence?: readonly string[];
};

type Edge<D extends string> = { readonly questionId: string } | { readonly disposition: D };

function invalidFlow(message: string): never {
  throw invalidDefinition([{ path: "flow", message }]);
}

export class DecisionFlow<Input, D extends string> {
  readonly definition: OrderedDefinition<Input>;
  readonly packedQuestionIds: readonly string[];
  readonly requiredNativeConfidence: readonly string[];
  readonly #start: string;
  readonly #graph: ReadonlyMap<string, ReadonlyMap<string, Edge<D>>>;

  constructor({ start, requiredNativeConfidence = [], ...spec }: FlowSpec<Input, D>) {
    if (!(start instanceof FlowBranch)) invalidFlow("expected a starting branch");
    const questions: ChoiceQuestion[] = [];
    const graph = new Map<string, ReadonlyMap<string, Edge<D>>>();
    const seen = new Set<FlowBranch<string, D>>();
    const active = new Set<FlowBranch<string, D>>();
    const pending = [{ node: start, exiting: false }];

    while (pending.length > 0) {
      const { node, exiting } = pending.pop()!;
      if (exiting) {
        active.delete(node);
        seen.add(node);
        continue;
      }
      if (active.has(node)) invalidFlow("cyclic question branches");
      if (seen.has(node)) continue;

      const { question, cases } = node;
      if (
        question?.kind !== QuestionKind.Choice ||
        typeof question.id !== "string" ||
        !Array.isArray(question.options) ||
        !isRecord(cases)
      ) {
        invalidFlow("a branch needs a choice question and explicit cases");
      }
      if (graph.has(question.id)) invalidFlow(`distinct branches reuse question ID "${question.id}"`);
      const edges = new Map<string, Edge<D>>();
      const children: FlowBranch<string, D>[] = [];
      for (const option of question.options) {
        if (typeof option?.id !== "string" || !Object.hasOwn(cases, option.id) || edges.has(option.id)) {
          invalidFlow(`"${question.id}" needs exactly one case for each declared option`);
        }
        const child = cases[option.id];
        if (child instanceof FlowBranch) {
          if (typeof child.question?.id !== "string") invalidFlow("invalid child question");
          edges.set(option.id, { questionId: child.question.id });
          children.push(child);
        } else if (typeof child === "string" && child.length > 0) {
          edges.set(option.id, { disposition: child });
        } else {
          invalidFlow("a case needs a disposition or a branch with a known input");
        }
      }
      if (Reflect.ownKeys(cases).length !== edges.size) invalidFlow(`unknown case for "${question.id}"`);
      graph.set(question.id, edges);
      questions.push(question);
      active.add(node);
      pending.push({ node, exiting: true });
      for (const child of children.reverse()) pending.push({ node: child, exiting: false });
    }

    if (
      !Array.isArray(requiredNativeConfidence) ||
      new Set(requiredNativeConfidence).size !== requiredNativeConfidence.length ||
      requiredNativeConfidence.some((id) => !graph.has(id))
    ) {
      invalidFlow("native confidence must name distinct flow questions");
    }
    this.requiredNativeConfidence = Object.freeze([...requiredNativeConfidence]);
    this.definition = defineOrderedDecision({ ...spec, questions });
    this.packedQuestionIds = Object.freeze(questions.map((question) => question.id));
    this.#start = start.question.id;
    this.#graph = graph;
    Object.freeze(this);
  }

  resolve(result: DecisionResult): FlowResult<D> {
    if (!result.ok) return result;
    const outcomes = new Map(result.envelope.outcomes.map((outcome) => [outcome.id, outcome]));
    const path: FlowStep[] = [];
    let questionId = this.#start;
    while (true) {
      const outcome = outcomes.get(questionId);
      if (outcome?.status !== OutcomeStatus.Answered || outcome.answer.kind !== QuestionKind.Choice) {
        throw new UrimError(ErrorCode.Internal, "accepted flow reply is missing a checked choice");
      }
      const selectedOptionId = outcome.answer.selectedOptionId;
      const edge = this.#graph.get(questionId)?.get(selectedOptionId);
      if (edge === undefined)
        throw new UrimError(ErrorCode.Internal, "accepted flow reply has an unknown choice");
      path.push(Object.freeze({ questionId, selectedOptionId }));
      if ("disposition" in edge)
        return Object.freeze({
          ...result,
          disposition: edge.disposition,
          path: Object.freeze(path),
        });
      questionId = edge.questionId;
    }
  }
}

export function defineDecisionFlow<Input, D extends string>(
  spec: FlowSpec<Input, D>,
): DecisionFlow<Input, D> {
  return new DecisionFlow(spec);
}
