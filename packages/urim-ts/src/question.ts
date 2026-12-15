import type { DecisionResult, QuestionOutcome } from "./decision-types.ts";
import { OutcomeStatus, QuestionKind } from "./vocabulary.ts";

type QuestionHead = { readonly id: string; readonly instructions: string };

export type QuestionOption<Id extends string = string> = { readonly id: Id; readonly description: string };
export type BinaryCriteria = { readonly yes: string; readonly no: string };

export type Noul = QuestionHead & {
  readonly kind: typeof QuestionKind.Noul;
  readonly criteria: BinaryCriteria | null;
  readonly options?: never;
  readonly levels?: never;
};

export type Choice<Queue extends string = string> = QuestionHead & {
  readonly kind: typeof QuestionKind.Choice;
  readonly options: readonly QuestionOption<Queue>[];
  readonly criteria?: never;
  readonly levels?: never;
};

export type Score<Level extends string = string> = QuestionHead & {
  readonly kind: typeof QuestionKind.Score;
  readonly levels: readonly QuestionOption<Level>[];
  readonly criteria?: never;
  readonly options?: never;
};

export type Question = Noul | Choice | Score;

/** Build plain data so definitions, stored locks and checked reads use the same question. */
export function Choice<const Id extends string>(fields: Omit<Choice<Id>, "kind">): Choice<Id> {
  return { ...fields, kind: QuestionKind.Choice };
}

/** A yes/no question. Omit criteria for a prompt shared across both provider families. */
export function Noul(
  fields: Omit<Noul, "kind" | "criteria"> & { readonly criteria?: BinaryCriteria | null },
): Noul {
  return {
    ...fields,
    kind: QuestionKind.Noul,
    criteria: fields.criteria ?? null,
  };
}

/** Order levels from lowest to highest. */
export function Score<const Id extends string>(fields: Omit<Score<Id>, "kind">): Score<Id> {
  return { ...fields, kind: QuestionKind.Score };
}

/** A checked application selection. The portable outcome remains on the envelope. */
export type QuestionAnswer<Id extends string | null, Native extends string | number> = {
  readonly selectedOptionId: Id;
  readonly nativeValue: Native;
};

export function readAnswer(
  result: DecisionResult,
  question: Noul,
): QuestionAnswer<"yes" | "no", number> | undefined;
export function readAnswer<Queue extends string>(
  result: DecisionResult,
  question: Choice<Queue>,
): QuestionAnswer<Queue, string> | undefined;
export function readAnswer<Level extends string>(
  result: DecisionResult,
  question: Score<Level>,
): QuestionAnswer<Level | null, number> | undefined;
export function readAnswer(
  result: DecisionResult,
  question: Question,
): QuestionAnswer<string | null, string | number> | undefined;
export function readAnswer(
  result: DecisionResult,
  question: Question,
): QuestionAnswer<string | null, string | number> | undefined {
  if (!result.ok) return undefined;

  const outcome = result.envelope.outcomes.find((item) => item.id === question.id);
  return checkedAnswer(outcome, question);
}

/** Read the selected yes/no branch. A missing answer stays distinct from false. */
export function readBoolean(result: DecisionResult, question: Noul): boolean | undefined {
  if (question.kind !== QuestionKind.Noul) return undefined;
  const answer = readAnswer(result, question);
  return answer === undefined ? undefined : answer.selectedOptionId === "yes";
}

export function checkedAnswer(
  outcome: QuestionOutcome | undefined,
  question: Question,
): QuestionAnswer<string | null, string | number> | undefined {
  if (outcome?.status !== OutcomeStatus.Answered || outcome.id !== question.id) return undefined;

  const answer = outcome.answer;
  const { selectedOptionId, nativeValue } = answer;

  switch (question.kind) {
    case QuestionKind.Noul:
      return answer.kind === question.kind && (selectedOptionId === "yes" || selectedOptionId === "no")
        ? { selectedOptionId, nativeValue }
        : undefined;
    case QuestionKind.Choice: {
      if (answer.kind !== question.kind) return undefined;
      const option = question.options.find((option) => option.id === selectedOptionId);
      return option === undefined ? undefined : { selectedOptionId: option.id, nativeValue };
    }
    case QuestionKind.Score: {
      if (answer.kind !== question.kind) return undefined;
      if (selectedOptionId === null) return { selectedOptionId, nativeValue };
      const level = question.levels.find((level) => level.id === selectedOptionId);
      return level === undefined ? undefined : { selectedOptionId: level.id, nativeValue };
    }
  }
}
