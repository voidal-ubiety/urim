import { isRecord } from "./camps/shared.ts";
import { jsonV2, oneOfV2 } from "./envelope-reader.ts";

type RequestIssue = { readonly type: "invalid_input" | "invalid_definition"; readonly message: string };

export function requestIssueV2(v: unknown): RequestIssue | null {
  const message = "invalid compiled request JSON/family/model/state";
  if (!isRecord(v)) return { type: "invalid_definition", message };
  if (!jsonV2(v)) {
    // Inspect data without invoking a rejected accessor. Keep the enclosing request's depth budget.
    const state = Object.getOwnPropertyDescriptor(v, "state");
    const invalidInput = state !== undefined && !jsonV2({ state: state.value });
    return { type: invalidInput ? "invalid_input" : "invalid_definition", message };
  }
  if (!["family", "model", "state", "questions", "acceptance", "captureRaw"].every(k => Object.hasOwn(v, k))
      || !oneOfV2(v.family, ["systemone", "decisions"]) || typeof v.model !== "string" || !v.model) {
    return { type: "invalid_definition", message };
  }
  if (!isRecord(v.state)) return { type: "invalid_input", message };
  const safeState = (x: unknown): boolean => typeof x === "number" ? !Number.isInteger(x) || Number.isSafeInteger(x) : Array.isArray(x) ? x.every(safeState) : isRecord(x) ? Object.values(x).every(safeState) : true;
  if (!safeState(v.state)) return { type: "invalid_input", message: "state contains an unsafe integer" };
  const issue = definitionIssue(v);
  return issue === null ? null : { type: "invalid_definition", message: issue };
}

function definitionIssue(v: Record<string, unknown>): string | null {
  if (!oneOfV2(v["acceptance"], ["strict", "partial"]) || typeof v["captureRaw"] !== "boolean") return "invalid acceptance or raw capture setting";
  const qs = v["questions"];
  if (!Array.isArray(qs) || qs.length < 1 || qs.length > 400) return "invalid questions";
  const seen = new Set<string>();
  for (const q of qs) {
    if (!isRecord(q) || !["id", "kind", "instructions"].every(k => Object.hasOwn(q, k)) || typeof q["id"] !== "string" || !q["id"] || seen.has(q["id"]) || typeof q["instructions"] !== "string") return "invalid or duplicate question ID/instructions";
    seen.add(q["id"]);
    if (q["kind"] === "binary") {
      const c = Object.hasOwn(q, "criteria") ? q["criteria"] : undefined;
      if (c !== null && (!isRecord(c) || !["yes", "no"].every(k => Object.hasOwn(c, k)) || typeof c["yes"] !== "string" || typeof c["no"] !== "string")) return `question "${q["id"]}": invalid binary criteria`;
      if (v["family"] === "decisions" && c !== null) return `question "${q["id"]}": separate binary criteria unsupported`;
    } else {
      if (q["kind"] !== "choice" && q["kind"] !== "ordinal") return `question "${q["id"]}": unsupported kind`;
      const options = q[q["kind"] === "choice" ? "options" : "levels"];
      if (!Object.hasOwn(q, q["kind"] === "choice" ? "options" : "levels") || !Array.isArray(options) || options.length < 2 || options.length > (q["kind"] === "choice" ? 255 : 10)) return `question "${q["id"]}": invalid option count`;
      const ids = new Set<string>();
      for (const o of options) {
        if (!isRecord(o) || !["id", "description"].every(k => Object.hasOwn(o, k)) || typeof o["id"] !== "string" || !o["id"] || ids.has(o["id"]) || typeof o["description"] !== "string") return `question "${q["id"]}": invalid or duplicate option`;
        ids.add(o["id"]);
      }
    }
  }
  return null;
}
