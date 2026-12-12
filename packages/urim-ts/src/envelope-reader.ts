/** Structural and self-consistency checks, not provenance, capability or serving-model attestation. */
import { costTraceOKV2 } from "./cost.ts";
import type { ErrorType, Issue } from "./errors.ts";
import type { DecisionEnvelope } from "./decision-types.ts";
import { isRecord, num } from "./camps/shared.ts";
import { PROBABILITY_TOLERANCE, EXPECTATION_TOLERANCE } from "./camps/validation.ts";
import { deepFreeze } from "./freeze.ts";

export const oneOfV2 = (v: unknown, choices: readonly string[]): v is string =>
  typeof v === "string" && choices.includes(v);
export const unitV2 = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;
export const countV2 = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
export const binaryMarginV2 = (p: number): number => Math.floor(Math.abs(2 * p - 1) * 1e12 + 0.5) / 1e12;
/** Defensive in-memory JSON depth bound: 64 for inputs, 128 for a frame containing retained raw input. */
export function jsonV2(v: unknown, maxDepth = 64, ancestors = new Set<object>(), depth = 0): boolean {
  if (depth > maxDepth) return false;
  if (v === null || typeof v === "string" || typeof v === "boolean") return true;
  if (typeof v === "number") return Number.isFinite(v);
  if (!isRecord(v) && !Array.isArray(v)) return false;
  if (ancestors.has(v) || Object.getOwnPropertySymbols(v).length > 0) return false;
  if (!Array.isArray(v) && ![Object.prototype, null].includes(Object.getPrototypeOf(v))) return false;
  const ds = Object.getOwnPropertyDescriptors(v);
  if (
    Array.isArray(v) &&
    (Object.keys(v).length !== v.length ||
      !Array.from({ length: v.length }, (_, i) => Object.hasOwn(v, String(i))).every(Boolean))
  )
    return false;
  ancestors.add(v);
  const ok = Object.values(ds).every(
    (d) => Object.hasOwn(d, "value") && jsonV2(d.value, maxDepth, ancestors, depth + 1),
  );
  ancestors.delete(v);
  return ok;
}
const own = (v: Record<string, unknown>, keys: readonly string[]) => keys.every((k) => Object.hasOwn(v, k));
const nullableUnit = (v: unknown) => v === null || unitV2(v);
const sameAcceptance = (mode: unknown, status: unknown, answered: number, total: number) =>
  (mode === "strict" || mode === "partial") &&
  status === (answered === total ? "accepted" : mode === "partial" && answered > 0 ? "partial" : "rejected");
function answerOK(a: unknown): boolean {
  if (
    !isRecord(a) ||
    !own(a, ["kind", "nativeValue", "selectedOptionId", "confidence", "distribution"]) ||
    !isRecord(a["confidence"])
  )
    return false;
  const c = a["confidence"],
    val = c["value"],
    source = c["source"],
    formula = c["formula"];
  if (!own(c, ["value", "source", "formula", "nativeValue"]) || !nullableUnit(c["nativeValue"])) return false;
  if (
    val === null
      ? source !== null || formula !== null
      : !unitV2(val) || !oneOfV2(source, ["native", "urim_derived"])
  )
    return false;
  if (source === "native" && (formula !== "provider_unspecified" || val !== c["nativeValue"])) return false;
  if (a["kind"] === "binary")
    return (
      unitV2(a["nativeValue"]) &&
      a["distribution"] === null &&
      a["selectedOptionId"] === (a["nativeValue"] >= 0.5 ? "yes" : "no") &&
      val === binaryMarginV2(a["nativeValue"]) &&
      source === "urim_derived" &&
      formula === "binary_margin_v1" &&
      c["nativeValue"] === null
    );
  if (!oneOfV2(a["kind"], ["choice", "ordinal"]) || source === "urim_derived") return false;
  if (
    a["kind"] === "choice" &&
    (typeof a["nativeValue"] !== "string" || a["nativeValue"] !== a["selectedOptionId"])
  )
    return false;
  if (
    a["kind"] === "ordinal" &&
    (num(a["nativeValue"]) === null || Number(a["nativeValue"]) < 0 || Number(a["nativeValue"]) > 9)
  )
    return false;
  const d = a["distribution"];
  if (d === null) return val === null && (a["kind"] === "choice" || a["selectedOptionId"] === null);
  if (!Array.isArray(d) || d.length < 2 || d.length > (a["kind"] === "choice" ? 255 : 10)) return false;
  const ids: string[] = [],
    ps: number[] = [];
  for (const item of d) {
    if (
      !isRecord(item) ||
      !own(item, ["optionId", "probability"]) ||
      typeof item["optionId"] !== "string" ||
      !item["optionId"] ||
      !unitV2(item["probability"])
    )
      return false;
    ids.push(item["optionId"]);
    ps.push(item["probability"]);
  }
  if (new Set(ids).size !== ids.length || Math.abs(ps.reduce((s, p) => s + p, 0) - 1) > PROBABILITY_TOLERANCE)
    return false;
  if (a["kind"] === "choice")
    return typeof a["selectedOptionId"] === "string" && ids.includes(a["selectedOptionId"]);
  return (
    Number(a["nativeValue"]) <= ids.length - 1 &&
    Math.abs(Number(a["nativeValue"]) - ps.reduce((s, p, i) => s + i * p, 0)) <= EXPECTATION_TOLERANCE &&
    a["selectedOptionId"] === ids[ps.indexOf(Math.max(...ps))]
  );
}
export function projectionIssuesV2(v: unknown): Issue[] {
  if (!isRecord(v)) return [{ path: "$", message: "projection must be an object" }];
  const issues: Issue[] = [],
    need = (path: string, ok: boolean) => {
      if (!ok) issues.push({ path, message: "invalid V2 member or inconsistent semantics" });
    };
  const os = v["outcomes"];
  let answered = 0;
  need("outcomes", Array.isArray(os) && os.length > 0 && os.length <= 400);
  if (Array.isArray(os)) {
    const ids = new Set<string>();
    for (const [i, o] of os.entries()) {
      const goodId =
        isRecord(o) &&
        own(o, ["id", "status"]) &&
        typeof o["id"] === "string" &&
        !!o["id"] &&
        !ids.has(o["id"]);
      need(`outcomes.${i}.id`, goodId);
      if (!isRecord(o)) continue;
      if (typeof o["id"] === "string") ids.add(o["id"]);
      if (o["status"] === "answered") answered++;
      const okay =
        o["status"] === "refused"
          ? (o["reason"] === null || typeof o["reason"] === "string") && !Object.hasOwn(o, "answer")
          : (o["status"] === "answered" ||
              (o["status"] === "abstained" && o["reason"] === "quality_threshold")) &&
            answerOK(o["answer"]);
      need(`outcomes.${i}`, okay);
    }
  }
  const ac = v["acceptance"];
  need(
    "acceptance",
    isRecord(ac) &&
      own(ac, ["mode", "status"]) &&
      Array.isArray(os) &&
      os.length > 0 &&
      sameAcceptance(ac["mode"], ac["status"], answered, os.length),
  );
  const model = v["modelIdentity"];
  need(
    "modelIdentity",
    isRecord(model) &&
      own(model, ["requested", "returned", "resolved"]) &&
      typeof model["requested"] === "string" &&
      !!model["requested"] &&
      (model["returned"] === null || typeof model["returned"] === "string") &&
      (model["resolved"] === null || typeof model["resolved"] === "string"),
  );
  const u = v["usage"];
  need(
    "usage",
    isRecord(u) &&
      own(u, ["inputTokens", "outputTokens"]) &&
      [u["inputTokens"], u["outputTokens"]].every((n) => n === null || countV2(n)),
  );
  return issues;
}
function timestampV2(v: unknown): boolean {
  if (typeof v !== "string") return false;
  const m =
    /^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.[0-9]{1,6})?(Z|[+-]([0-9]{2}):([0-9]{2}))$/.exec(
      v,
    );
  if (!m) return false;
  const y = Number(m[1]),
    month = Number(m[2]),
    day = Number(m[3]);
  const days = [
    31,
    y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0) ? 29 : 28,
    31,
    30,
    31,
    30,
    31,
    31,
    30,
    31,
    30,
    31,
  ];
  return (
    y >= 1 &&
    month >= 1 &&
    month <= 12 &&
    day >= 1 &&
    day <= days[month - 1]! &&
    Number(m[4]) <= 23 &&
    Number(m[5]) <= 59 &&
    Number(m[6]) <= 59 &&
    (m[7] === "Z" || (Number(m[8]) <= 23 && Number(m[9]) <= 59))
  );
}
const errorTypes = {
  invalid_input: true,
  invalid_definition: true,
  lock_violation: true,
  auth: true,
  invalid_request: true,
  refused: true,
  limit_exceeded: true,
  timeout: true,
  provider_unavailable: true,
  rate_limited: true,
  quota_exceeded: true,
  nonconformant_response: true,
  budget: true,
  cancelled: true,
  all_tiers_failed: true,
  internal: true,
} satisfies Record<ErrorType, true>;
const errorTypeV2 = (v: unknown): v is ErrorType => typeof v === "string" && Object.hasOwn(errorTypes, v);
function timingOKV2(a: Record<string, unknown>): boolean {
  const t = a["timing"];
  if (!Object.hasOwn(a, "timing")) return !Object.hasOwn(a, "cost");
  if (
    !isRecord(t) ||
    !own(t, ["allocationMs", "totalRemainingMs", "effectiveTimeoutMs", "timeoutScope", "dispatchStarted"]) ||
    typeof t["dispatchStarted"] !== "boolean"
  )
    return false;
  const positive = (v: unknown) => num(v) !== null && Number(v) > 0;
  const nonnegative = (v: unknown) => num(v) !== null && Number(v) >= 0;
  if (
    (t["allocationMs"] !== null && !positive(t["allocationMs"])) ||
    (t["totalRemainingMs"] !== null && !nonnegative(t["totalRemainingMs"]))
  )
    return false;
  const allocation = t["allocationMs"] as number | null,
    remaining = t["totalRemainingMs"] as number | null;
  const effective =
    allocation === null ? remaining : remaining === null ? allocation : Math.min(allocation, remaining);
  if (
    t["effectiveTimeoutMs"] !== effective ||
    !(t["timeoutScope"] === null || oneOfV2(t["timeoutScope"], ["attempt", "total", "transport"]))
  )
    return false;
  if (
    (oneOfV2(a["outcome"], ["ok", "acceptance_failed"]) && !t["dispatchStarted"]) ||
    (oneOfV2(a["outcome"], ["skipped_budget", "skipped_unsupported"]) && t["dispatchStarted"])
  )
    return false;
  if (remaining === 0 && t["dispatchStarted"]) return false;
  if (t["timeoutScope"] !== null && a["outcome"] !== "timeout") return false;
  if (
    t["timeoutScope"] === "attempt" &&
    !(allocation !== null && (remaining === null || allocation < remaining))
  )
    return false;
  if (t["timeoutScope"] === "total" && !(remaining !== null && effective === remaining)) return false;
  if (t["timeoutScope"] === "transport" && !t["dispatchStarted"]) return false;
  if (Object.hasOwn(a, "cost")) {
    if (!costTraceOKV2(a["cost"])) return false;
    const cost = a["cost"] as Record<string, unknown>;
    if ((cost["billing"] === "unknown") !== t["dispatchStarted"]) return false;
  }
  return true;
}
function attemptDetailsV2(a: Record<string, unknown>): boolean {
  if (!timingOKV2(a)) return false;
  const p = a["projection"],
    assessments = a["assessments"],
    error = a["error"],
    cap = a["capability"];
  if (Object.hasOwn(a, "projection") && projectionIssuesV2(p).length) return false;
  if (
    Object.hasOwn(a, "error") &&
    (!isRecord(error) ||
      !own(error, ["type", "message"]) ||
      typeof error["message"] !== "string" ||
      !(errorTypeV2(error["type"]) || error["type"] === "acceptance_failed") ||
      error["type"] !==
        (a["outcome"] === "skipped_unsupported"
          ? "invalid_definition"
          : a["outcome"] === "skipped_budget"
            ? "budget"
            : a["outcome"]) ||
      (Object.hasOwn(error, "tier") && error["tier"] !== a["tier"]) ||
      (Object.hasOwn(error, "status") &&
        !(countV2(error["status"]) && error["status"] >= 100 && error["status"] <= 599)) ||
      (Object.hasOwn(error, "requestId") && typeof error["requestId"] !== "string") ||
      (Object.hasOwn(error, "retryAfterMs") &&
        !(num(error["retryAfterMs"]) !== null && Number(error["retryAfterMs"]) >= 0)))
  )
    return false;
  if (
    Object.hasOwn(a, "capability") &&
    (!isRecord(cap) ||
      !own(cap, ["id", "revision", "digest"]) ||
      ![cap["id"], cap["revision"], cap["digest"]].every((v) => typeof v === "string" && !!v))
  )
    return false;
  if (
    a["outcome"] === "acceptance_failed" &&
    (!isRecord(p) || !isRecord(p["acceptance"]) || p["acceptance"]["status"] !== "rejected")
  )
    return false;
  if (a["outcome"] === "skipped_unsupported" && (!isRecord(error) || Object.hasOwn(a, "projection")))
    return false;
  if (!Object.hasOwn(a, "assessments")) return true;
  if (!Array.isArray(assessments) || !isRecord(p) || !Array.isArray(p["outcomes"])) return false;
  const ids = new Set<string>();
  return assessments.every((r) => {
    if (
      !isRecord(r) ||
      !own(r, ["questionId", "metric", "cutoff", "value", "passes", "reason"]) ||
      typeof r["questionId"] !== "string" ||
      ids.has(r["questionId"]) ||
      !oneOfV2(r["metric"], ["native_confidence", "binary_margin_v1"]) ||
      !nullableUnit(r["cutoff"]) ||
      !nullableUnit(r["value"])
    )
      return false;
    ids.add(r["questionId"]);
    const o = (p["outcomes"] as Record<string, unknown>[]).find((o) => o["id"] === r["questionId"]);
    if (!o || o["status"] === "refused" || !isRecord(o["answer"]) || !isRecord(o["answer"]["confidence"]))
      return false;
    const c = o["answer"]["confidence"];
    const matches =
      r["metric"] === "native_confidence"
        ? c["source"] === "native" && c["formula"] === "provider_unspecified"
        : c["source"] === "urim_derived" && c["formula"] === "binary_margin_v1";
    const value = matches ? c["value"] : null,
      passes = r["cutoff"] === null || (value !== null && Number(value) >= Number(r["cutoff"]));
    return (
      r["value"] === value &&
      r["passes"] === passes &&
      r["reason"] ===
        (r["cutoff"] === null
          ? "no_cutoff"
          : value === null
            ? "metric_unavailable"
            : passes
              ? "passed"
              : "below_cutoff") &&
      (passes ? o["status"] === "answered" : o["status"] === "abstained")
    );
  });
}
export type EnvelopeReadV2 =
  { ok: true; envelope: DecisionEnvelope } | { ok: false; issues: readonly Issue[] };
export function readDecisionEnvelope(v: unknown): EnvelopeReadV2 {
  if (!isRecord(v) || !jsonV2(v, 128))
    return { ok: false, issues: [{ path: "$", message: "envelope must contain bounded acyclic JSON" }] };
  const issues = projectionIssuesV2(v);
  const need = (path: string, ok: boolean) => {
    if (!ok) issues.push({ path, message: "missing or invalid V2 frame member" });
  };
  need(
    "frame",
    own(v, [
      "envelope",
      "contract",
      "tier",
      "thresholds",
      "fallback",
      "attempts",
      "usage",
      "requestIds",
      "at",
    ]),
  );
  need("envelope", v["envelope"] === "urim/2");
  const c = v["contract"],
    t = v["tier"],
    u = v["usage"],
    f = v["fallback"];
  need(
    "contract",
    isRecord(c) && own(c, ["id", "hash"]) && typeof c["id"] === "string" && typeof c["hash"] === "string",
  );
  need(
    "tier",
    isRecord(t) &&
      own(t, ["id", "provider", "model", "version", "camp", "role", "questionTypes"]) &&
      ["id", "provider", "model", "version"].every((k) => typeof t[k] === "string") &&
      oneOfV2(t["camp"], ["systemone", "decisions"]) &&
      oneOfV2(t["role"], ["primary", "fallback"]) &&
      Array.isArray(t["questionTypes"]) &&
      t["questionTypes"].every((q) => oneOfV2(q, ["noul", "choice", "score"])),
  );
  const cuts = v["thresholds"];
  need(
    "thresholds",
    isRecord(cuts) &&
      Object.values(cuts).every(
        (cut) =>
          isRecord(cut) &&
          own(cut, ["value", "source", "passes", "confidence"]) &&
          nullableUnit(cut["value"]) &&
          nullableUnit(cut["confidence"]) &&
          oneOfV2(cut["source"], ["lock", "default", "none"]) &&
          typeof cut["passes"] === "boolean",
      ),
  );
  need(
    "fallback",
    f === null ||
      (isRecord(f) &&
        own(f, ["from", "reason", "attempts"]) &&
        typeof f["from"] === "string" &&
        (errorTypeV2(f["reason"]) || oneOfV2(f["reason"], ["acceptance_failed", "unsupported"])) &&
        countV2(f["attempts"])),
  );
  const ats = v["attempts"];
  need(
    "attempts",
    Array.isArray(ats) &&
      ats.every(
        (a) =>
          isRecord(a) &&
          own(a, ["tier", "outcome", "latencyMs"]) &&
          typeof a["tier"] === "string" &&
          (errorTypeV2(a["outcome"]) ||
            a["outcome"] === "ok" ||
            oneOfV2(a["outcome"], ["skipped_budget", "acceptance_failed", "skipped_unsupported"])) &&
          num(a["latencyMs"]) !== null &&
          Number(a["latencyMs"]) >= 0 &&
          attemptDetailsV2(a),
      ),
  );
  if (Array.isArray(ats)) {
    let reserved: unknown = "0",
      unknown: unknown = 0,
      scope: string | undefined;
    for (const a of ats)
      if (isRecord(a) && isRecord(a["cost"])) {
        const c = a["cost"],
          price = c["priceTable"],
          ref = isRecord(price) ? [price["id"], price["asOf"], price["url"]] : null,
          key = JSON.stringify([c["mode"], c["currency"], c["limit"], ref]);
        need(
          "attempts.cost",
          c["reservedBefore"] === reserved &&
            c["unknownBefore"] === unknown &&
            (scope === undefined || scope === key),
        );
        scope ??= key;
        reserved = c["reservedAfter"];
        unknown = c["unknownAfter"];
      }
  }
  const cost = isRecord(u) ? u["cost"] : undefined;
  const price = isRecord(cost) ? cost["priceTable"] : undefined;
  need(
    "usage.cost",
    isRecord(u) &&
      own(u, ["cost"]) &&
      (cost === null ||
        (isRecord(cost) &&
          own(cost, ["amount", "currency", "source"]) &&
          num(cost["amount"]) !== null &&
          Number(cost["amount"]) >= 0 &&
          typeof cost["currency"] === "string" &&
          oneOfV2(cost["source"], ["provider", "estimated"]) &&
          (!Object.hasOwn(cost, "priceTable") ||
            (isRecord(price) &&
              own(price, ["id", "asOf", "url"]) &&
              ["id", "asOf", "url"].every((k) => typeof price[k] === "string"))))),
  );
  need(
    "requestIds",
    isRecord(v["requestIds"]) && Object.values(v["requestIds"]).every((x) => typeof x === "string"),
  );
  need("at", timestampV2(v["at"]));
  return issues.length
    ? { ok: false, issues }
    : { ok: true, envelope: deepFreeze(structuredClone(v)) as unknown as DecisionEnvelope };
}
