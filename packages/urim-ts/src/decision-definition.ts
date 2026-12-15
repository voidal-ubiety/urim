/** Author ordered questions with compact or fully resolved tiers. */
import type { Definition, SchemaAdapter, Tier } from "./types.ts";
import type { Question } from "./question.ts";
import { invalidDefinition } from "./errors.ts";
import { deepFreeze } from "./freeze.ts";
import { isJsonValue, oneOf } from "./validation.ts";
import { checkDecisionRequest } from "./request-validation.ts";

export type CompactTier = Pick<Tier, "provider" | "model">;
export type OrderedDefinition<I = unknown, T extends CompactTier = Tier | CompactTier> = Pick<
  Definition<I>,
  "contract" | "input" | "prepare"
> & {
  readonly imageField?: string;
  readonly tiers: readonly T[];
  readonly questions: readonly Question[];
};

export type ResolvedDefinition<I = unknown> = OrderedDefinition<I, Tier>;

export function defineResolvedDecision<I>(spec: ResolvedDefinition<I>): ResolvedDefinition<I> {
  return captureDefinition(spec, false);
}

export function defineOrderedDecision<I>(spec: OrderedDefinition<I>): OrderedDefinition<I> {
  return captureDefinition(spec, true);
}

function captureDefinition<I, T extends CompactTier>(
  spec: OrderedDefinition<I, T>,
  allowCompact: boolean,
): OrderedDefinition<I, T> {
  const bad = (message: string): never => {
    throw invalidDefinition([{ path: "definition", message }]);
  };
  if (
    !spec ||
    typeof spec.contract !== "string" ||
    !spec.contract ||
    !spec.input ||
    typeof spec.input.parse !== "function" ||
    typeof spec.input.toJSONSchema !== "function" ||
    (spec.prepare !== undefined && typeof spec.prepare !== "function")
  )
    bad("invalid definition/schema/preparation");
  if (
    spec.imageField !== undefined &&
    (typeof spec.imageField !== "string" || !spec.imageField.trim())
  )
    bad("invalid image field");
  if (
    Object.keys(spec).some(
      (k) => !["contract", "tiers", "input", "prepare", "questions", "imageField"].includes(k),
    )
  )
    bad("unknown definition feature");
  if (!Array.isArray(spec.tiers) || !spec.tiers.length || !isJsonValue(spec.tiers)) bad("invalid tiers");
  const ids = new Set<string>();
  for (const entry of spec.tiers) {
    const t: Partial<Tier> = entry;
    if (
      !t ||
      typeof t !== "object" ||
      Object.keys(t).some(
        (k) => !["id", "provider", "model", "version", "camp", "questionTypes"].includes(k),
      )
    )
      bad("invalid tier fields");
    if (
      allowCompact &&
      Object.keys(t).length === 2 &&
      typeof t.provider === "string" &&
      t.provider &&
      typeof t.model === "string" &&
      t.model &&
      Object.hasOwn(t, "provider") &&
      Object.hasOwn(t, "model")
    )
      continue;
    if (
      typeof t.id !== "string" ||
      typeof t.provider !== "string" ||
      !t.provider ||
      typeof t.model !== "string" ||
      !t.model ||
      typeof t.version !== "string" ||
      !/^[0-9A-Za-z][0-9A-Za-z.\-_]*$/.test(t.version) ||
      t.id !== `${t.provider}/${t.model}@${t.version}` ||
      ids.has(t.id) ||
      !oneOf(t.camp, ["systemone", "decisions"]) ||
      !Array.isArray(t.questionTypes) ||
      t.questionTypes.some((q) => !oneOf(q, ["noul", "choice", "score"])) ||
      new Set(t.questionTypes).size !== t.questionTypes.length
    )
      bad("invalid or duplicate tier identity/types");
    ids.add(t.id!);
  }
  const check = checkDecisionRequest({
    family: "systemone",
    model: "definition",
    state: {},
    questions: spec.questions,
    acceptance: "strict",
    captureRaw: false,
  });
  if (check.type !== "valid") bad(check.message);
  for (const q of spec.questions) {
    const allowed = [
      "id",
      "kind",
      "instructions",
      q.kind === "binary" ? "criteria" : q.kind === "choice" ? "options" : "levels",
    ];
    if (Object.keys(q).some((k) => !allowed.includes(k)))
      bad(`question "${q.id}": unknown question feature`);
    if (
      q.kind === "binary" &&
      q.criteria !== null &&
      Object.keys(q.criteria).some((k) => k !== "yes" && k !== "no")
    )
      bad(`question "${q.id}": unknown binary criterion`);
    if (
      q.kind !== "binary" &&
      (q.kind === "choice" ? q.options : q.levels).some((o) =>
        Object.keys(o).some((k) => k !== "id" && k !== "description"),
      )
    )
      bad(`question "${q.id}": unknown option feature`);
  }
  // Snapshot data; capture callback bindings without freezing the caller's schema adapter.
  const adapter = spec.input,
    parse = adapter.parse,
    schema = adapter.toJSONSchema;
  const input: SchemaAdapter<I> = Object.freeze({
    parse: (v: unknown) => parse.call(adapter, v),
    toJSONSchema: () => schema.call(adapter),
  });
  const tiers = deepFreeze(structuredClone(spec.tiers));
  return Object.freeze({
    contract: spec.contract,
    tiers,
    input,
    questions: deepFreeze(structuredClone(spec.questions)),
    ...(spec.imageField === undefined ? {} : { imageField: spec.imageField }),
    ...(spec.prepare === undefined ? {} : { prepare: spec.prepare }),
  });
}
