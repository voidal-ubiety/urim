import type { DecisionResult } from "./decision-types.ts";
import { OutcomeStatus, QuestionKind } from "./vocabulary.ts";

type QuestionHead = { readonly id: string; readonly instructions: string };

export type QuestionOption<Id extends string = string> = { readonly id: Id; readonly description: string };
export type BinaryCriteria = { readonly yes: string; readonly no: string };

export type BinaryQuestion = QuestionHead & {
  readonly kind: typeof QuestionKind.Binary;
  readonly criteria: BinaryCriteria | null;
  readonly options?: never;
  readonly levels?: never;
};

export type ChoiceQuestion<Queue extends string = string> = QuestionHead & {
  readonly kind: typeof QuestionKind.Choice;
  readonly options: readonly QuestionOption<Queue>[];
  readonly criteria?: never;
  readonly levels?: never;
};

export type OrdinalQuestion<Level extends string = string> = QuestionHead & {
  readonly kind: typeof QuestionKind.Ordinal;
  readonly levels: readonly QuestionOption<Level>[];
  readonly criteria?: never;
  readonly options?: never;
};

export type Question = BinaryQuestion | ChoiceQuestion | OrdinalQuestion;

/** A checked application selection. The portable outcome remains on the envelope. */
export type QuestionAnswer<Id extends string | null, Native extends string | number> = {
  readonly selectedOptionId: Id;
  readonly nativeValue: Native;
};

export function readAnswer(result: DecisionResult, question: BinaryQuestion): QuestionAnswer<"yes" | "no", number> | undefined;
export function readAnswer<Queue extends string>(result: DecisionResult, question: ChoiceQuestion<Queue>): QuestionAnswer<Queue, string> | undefined;
export function readAnswer<Level extends string>(result: DecisionResult, question: OrdinalQuestion<Level>): QuestionAnswer<Level | null, number> | undefined;
export function readAnswer(result: DecisionResult, question: Question): QuestionAnswer<string | null, string | number> | undefined;
export function readAnswer(result: DecisionResult, question: Question): QuestionAnswer<string | null, string | number> | undefined {
  if (!result.ok) return undefined;
  const outcome = result.envelope.outcomes.find(item => item.id === question.id);
  if (outcome?.status !== OutcomeStatus.Answered) return undefined;

  const answer = outcome.answer;
  const { selectedOptionId, nativeValue } = answer;
  switch (question.kind) {
    case QuestionKind.Binary:
      return answer.kind === question.kind && (selectedOptionId === "yes" || selectedOptionId === "no")
        ? { selectedOptionId, nativeValue } : undefined;
    case QuestionKind.Choice: {
      if (answer.kind !== question.kind) return undefined;
      const option = question.options.find(option => option.id === selectedOptionId);
      return option === undefined ? undefined : { selectedOptionId: option.id, nativeValue };
    }
    case QuestionKind.Ordinal: {
      if (answer.kind !== question.kind) return undefined;
      if (selectedOptionId === null) return { selectedOptionId, nativeValue };
      const level = question.levels.find(level => level.id === selectedOptionId);
      return level === undefined ? undefined : { selectedOptionId: level.id, nativeValue };
    }
  }
}
