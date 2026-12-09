// Request-aware native validation. Constants implement the portable profile's declared tolerances.
import type { Camp, Definition, Question } from "../types.ts";
import { isRecord, num } from "./shared.ts";

export const PROBABILITY_TOLERANCE = 1e-6;
export const EXPECTATION_TOLERANCE = 1e-5;
const unit = (v: unknown): v is number => num(v) !== null && (v as number) >= 0 && (v as number) <= 1;
type Native = Record<string, unknown>;
export type NativeValidation = { ok: true; answers: ReadonlyMap<string, Native> } | { ok: false; message: string };
const fail = (message: string): NativeValidation => ({ ok: false, message });
const exactKeys = (value: Native, keys: readonly string[]) =>
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

function validateOne(q: Question, a: Native, family: Camp, sentinel: boolean, ids: readonly string[], optionalScoreLegend: boolean): string | null {
  if (!Object.hasOwn(a, "type")) return "missing native kind";
  if (family === "decisions" && a["type"] === "refusal") return null;
  const expected = q.type === "noul" && family === "decisions" ? "predicate" : q.type;
  if (a["type"] !== expected) return "native kind differs from the requested question";
  if (q.type === "noul") {
    const key = family === "systemone" ? "noul" : "probability";
    return Object.hasOwn(a, key) && unit(a[key]) ? null : "probability must be finite and within [0,1]";
  }
  if (!Object.hasOwn(a, "confidence") || !unit(a["confidence"])) return "missing or invalid native confidence";
  if (q.type === "choice" && (!Object.hasOwn(a, "choice") || typeof a["choice"] !== "string" || !Object.hasOwn(q.options, a["choice"]))) {
    return "choice is outside the requested string IDs";
  }
  if (q.type === "score") {
    const score = a["score"];
    if (!Object.hasOwn(a, "score") || typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > ids.length - 1) return "expected score is outside the requested index range";
    if (family === "systemone" && (!optionalScoreLegend || Object.hasOwn(a, "legend"))) {
      const legend = a["legend"];
      if (!Object.hasOwn(a, "legend") || !isRecord(legend) || !exactKeys(legend, ids.map((_, i) => String(i))) || ids.some((id, i) => legend[String(i)] !== q.options[id])) {
        return "score legend differs from the requested criteria";
      }
    }
  }
  if (!Object.hasOwn(a, "probabilities")) return "missing native distribution";
  const p = a["probabilities"];
  if (family === "systemone" ? !isRecord(p) : !Array.isArray(p)) return "wrong native distribution shape";
  // A caller must explicitly enable a documented scoped extension; shipped descriptors do not.
  if (sentinel && a["confidence"] === 0 && Object.keys(p as object).length === 0) return null;
  let ps: number[];
  if (family === "systemone") {
    const values = p as Native;
    const keys = q.type === "score" ? ids.map((_, i) => String(i)) : ids;
    if (!exactKeys(values, keys) || !keys.every(key => unit(values[key]))) return "incomplete or invalid native distribution";
    ps = keys.map(key => values[key] as number);
  } else {
    const rows = p as unknown[];
    if (rows.length !== ids.length) return "incomplete native distribution";
    const byId = new Map<string, number>();
    const positions = new Map(ids.map((id, i) => [id, i]));
    for (const row of rows) {
      if (!isRecord(row)) return "invalid native distribution entry";
      const key = q.type === "score" ? "label" : "value";
      const id = row[key];
      if (!Object.hasOwn(row, key) || typeof id !== "string" || !positions.has(id) || byId.has(id) || !Object.hasOwn(row, "probability") || !unit(row["probability"])) return "invalid or duplicate native distribution ID/probability";
      if (q.type === "score" && (!Object.hasOwn(row, "value") || !Number.isInteger(row["value"]) || row["value"] !== positions.get(id))) return "score position differs from requested level";
      byId.set(id, row["probability"]);
    }
    ps = ids.map(id => byId.get(id) as number);
  }
  if (Math.abs(ps.reduce((sum, value) => sum + value, 0) - 1) > PROBABILITY_TOLERANCE) return "distribution does not sum to one";
  if (q.type === "score" && Math.abs(Number(a["score"]) - ps.reduce((sum, value, i) => sum + i * value, 0)) > EXPECTATION_TOLERANCE) return "expected score disagrees with the distribution";
  if (q.type === "choice" && family === "systemone" && ps[ids.indexOf(a["choice"] as string)] !== ps.reduce((best, value) => Math.max(best, value), -Infinity)) return "choice is not a modal option";
  return null;
}

/** No normalization/mutation. Well-formed refusals remain native outcomes for the consumer's policy. */
export function validateNativeAnswers(def: Definition, body: unknown, family: Camp, sentinel = false): NativeValidation {
  return validateNativeQuestions(def.questions, body, family, sentinel);
}

/** The response boundary can supply the exact order of a compiled request without changing V1 order. */
export function validateNativeQuestions(questions: Definition["questions"], body: unknown, family: Camp,
  sentinel = false, optionOrder?: ReadonlyMap<string, readonly string[]>, optionalScoreLegend = false): NativeValidation {
  if (!isRecord(body) || !Object.hasOwn(body, "answers")) return fail("response has no native answers");
  const given = body["answers"];
  if (family === "systemone" ? !isRecord(given) : !Array.isArray(given)) return fail("wrong native answers shape");
  const answers = new Map<string, Native>();
  const entries: [unknown, unknown][] = family === "systemone" ? Object.entries(given as Native)
    : (given as unknown[]).map(a => [isRecord(a) && Object.hasOwn(a, "name") ? a["name"] : undefined, a]);
  for (const [name, answer] of entries) {
    if (typeof name !== "string" || !Object.hasOwn(questions, name) || answers.has(name)) return fail("unknown, missing or duplicate answer name for named request");
    if (!isRecord(answer)) return fail(`question "${name}": invalid native answer`);
    answers.set(name, answer);
  }
  for (const [name, q] of Object.entries(questions)) {
    const answer = answers.get(name);
    if (answer === undefined) return fail(`question "${name}" not answered`);
    const ids = optionOrder?.get(name) ?? Object.keys(q.options);
    if (ids.length !== Object.keys(q.options).length || new Set(ids).size !== ids.length || ids.some(id => !Object.hasOwn(q.options, id))) return fail(`question "${name}": invalid explicit option order`);
    const issue = validateOne(q, answer, family, sentinel, ids, optionalScoreLegend);
    if (issue !== null) return fail(`question "${name}": ${issue}`);
  }
  return { ok: true, answers };
}
