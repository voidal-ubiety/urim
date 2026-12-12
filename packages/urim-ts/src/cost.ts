/** Pure one-call estimated exposure. No actual billing, refunds, private ledger or I/O. */
import type { CompiledRequestV2, CostPolicyV2, CostEstimateV2, CostTraceV2 } from "./decision-types.ts";
import { estimateInputTokens } from "./plan.ts";
const countV2 = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const one = (v: unknown, choices: readonly string[]) => typeof v === "string" && choices.includes(v);
import { isRecord } from "./camps/shared.ts";
// Canonical decimal strings let 0.1 + 0.2 equal 0.3 without a permissive float tolerance.
const parts = (s: string): [bigint, number] => {
  const [a, b = ""] = s.split(".");
  return [BigInt(a! + b), b.length];
};
const decimal = (n: bigint, scale: number): string => {
  let s = n.toString().padStart(scale + 1, "0");
  if (scale) s = s.slice(0, -scale) + "." + s.slice(-scale);
  return s.includes(".") ? s.replace(/0+$/, "").replace(/\.$/, "") : s;
};
export function decimalV2(n: number): string {
  const [mantissa, exp = "0"] = String(n).split("e"),
    [a, b = ""] = mantissa!.split(".");
  const scale = b.length - Number(exp),
    units = BigInt(a! + b);
  return scale < 0 ? decimal(units * 10n ** BigInt(-scale), 0) : decimal(units, scale);
}
export function addDecimalV2(a: string, b: string): string {
  const [x, m] = parts(a),
    [y, n] = parts(b),
    s = Math.max(m, n);
  return decimal(x * 10n ** BigInt(s - m) + y * 10n ** BigInt(s - n), s);
}
export function overDecimalV2(a: string, b: string): boolean {
  const [x, m] = parts(a),
    [y, n] = parts(b),
    s = Math.max(m, n);
  return x * 10n ** BigInt(s - m) > y * 10n ** BigInt(s - n);
}
export const isDecimalV2 = (s: unknown): s is string =>
  typeof s === "string" && s.length <= 1024 && /^(?:0|[1-9][0-9]*)(?:\.[0-9]*[1-9])?$/.test(s);
const money = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
export function validCostPolicyV2(p: unknown): p is CostPolicyV2 {
  if (
    !isRecord(p) ||
    !Object.keys(p).every((k) => ["mode", "maxCost", "currency", "prices"].includes(k)) ||
    !one(p["mode"], ["per_attempt_estimate", "total_estimated_exposure"]) ||
    !money(p["maxCost"]) ||
    typeof p["currency"] !== "string" ||
    !p["currency"]
  )
    return false;
  const t = p["prices"];
  if (t === undefined || t === null) return true;
  return (
    isRecord(t) &&
    ["id", "asOf", "url"].every((k) => typeof t[k] === "string" && !!t[k]) &&
    isRecord(t["entries"]) &&
    Object.values(t["entries"]).every(
      (e) =>
        isRecord(e) &&
        typeof e["currency"] === "string" &&
        !!e["currency"] &&
        Object.keys(e).every((k) =>
          ["currency", "perCall", "perMInputTokens", "perMOutputTokens", "source"].includes(k),
        ) &&
        (!Object.hasOwn(e, "perCall") || money(e["perCall"])) &&
        ["perMInputTokens", "perMOutputTokens"].every(
          (k) => !Object.hasOwn(e, k) || e[k] === null || money(e[k]),
        ) &&
        (!Object.hasOwn(e, "source") || e["source"] === null || typeof e["source"] === "string"),
    )
  );
}
export function estimateCostV2(c: CompiledRequestV2, p: CostPolicyV2): CostEstimateV2 {
  const table = p.prices,
    entry = table?.entries[c.wire.tierId];
  const priceTable = table
    ? {
        id: table.id,
        asOf: table.asOf,
        url: table.url,
      }
    : null;
  const base = {
    priceTable,
    priceSource: entry?.source ?? null,
    inputBytes: null,
  };
  if (!entry)
    return {
      ...base,
      estimate: null,
      source: null,
      reason: "missing_price",
    };
  if (entry.currency !== p.currency)
    return {
      ...base,
      estimate: null,
      source: null,
      reason: "currency_mismatch",
    };
  if (entry.perCall !== undefined)
    return {
      ...base,
      estimate: decimalV2(entry.perCall),
      source: "per_call",
      reason: null,
    };
  if (entry.perMInputTokens == null)
    return {
      ...base,
      estimate: null,
      source: null,
      reason: "unknown_input_price",
    };
  const inputBytes = estimateInputTokens(c.wire),
    [n, scale] = parts(decimalV2(entry.perMInputTokens));
  return {
    ...base,
    inputBytes,
    estimate: decimal(n * BigInt(inputBytes), scale + 6),
    source: "estimated_pre_call",
    reason: null,
  };
}
export type ExposureStateV2 = {
  readonly reserved: string;
  readonly unknown: number;
};
export function admitCostV2(p: CostPolicyV2, e: CostEstimateV2, state: ExposureStateV2): boolean {
  return (
    e.estimate === null ||
    !overDecimalV2(
      p.mode === "total_estimated_exposure" ? addDecimalV2(state.reserved, e.estimate) : e.estimate,
      decimalV2(p.maxCost),
    )
  );
}
export function costTraceV2(
  p: CostPolicyV2,
  e: CostEstimateV2,
  state: ExposureStateV2,
  started: boolean,
): CostTraceV2 {
  return {
    ...e,
    mode: p.mode,
    currency: p.currency,
    limit: decimalV2(p.maxCost),
    reservedBefore: state.reserved,
    reservedAfter: started && e.estimate !== null ? addDecimalV2(state.reserved, e.estimate) : state.reserved,
    unknownBefore: state.unknown,
    unknownAfter: state.unknown + (started && e.estimate === null ? 1 : 0),
    billing: started ? "unknown" : "not_dispatched",
  };
}
/** Checks arithmetic/provenance shape only; no claim that an execution or price was truthful. */
export function costTraceOKV2(v: unknown): boolean {
  if (
    !isRecord(v) ||
    ![
      "mode",
      "currency",
      "limit",
      "estimate",
      "source",
      "reason",
      "priceTable",
      "priceSource",
      "inputBytes",
      "reservedBefore",
      "reservedAfter",
      "unknownBefore",
      "unknownAfter",
      "billing",
    ].every((k) => Object.hasOwn(v, k))
  )
    return false;
  if (
    !one(v["mode"], ["per_attempt_estimate", "total_estimated_exposure"]) ||
    typeof v["currency"] !== "string" ||
    !v["currency"] ||
    !["limit", "reservedBefore", "reservedAfter"].every((k) => isDecimalV2(v[k])) ||
    !countV2(v["unknownBefore"]) ||
    !countV2(v["unknownAfter"]) ||
    !one(v["billing"], ["unknown", "not_dispatched"])
  )
    return false;
  const known = v["estimate"] !== null,
    started = v["billing"] === "unknown";
  if (
    known
      ? !isDecimalV2(v["estimate"]) ||
        !one(v["source"], ["per_call", "estimated_pre_call"]) ||
        v["reason"] !== null
      : v["source"] !== null ||
        !one(v["reason"], ["missing_price", "currency_mismatch", "unknown_input_price"])
  )
    return false;
  const table = v["priceTable"];
  if (
    table !== null &&
    (!isRecord(table) || !["id", "asOf", "url"].every((k) => typeof table[k] === "string" && !!table[k]))
  )
    return false;
  if (
    (v["priceSource"] !== null && typeof v["priceSource"] !== "string") ||
    (v["inputBytes"] !== null && !countV2(v["inputBytes"]))
  )
    return false;
  if ((known && table === null) || (v["source"] === "estimated_pre_call" && v["inputBytes"] === null))
    return false;
  const before = v["reservedBefore"] as string,
    after = started && known ? addDecimalV2(before, v["estimate"] as string) : before;
  return (
    v["reservedAfter"] === after &&
    v["unknownAfter"] === v["unknownBefore"] + (started && !known ? 1 : 0) &&
    (!started ||
      !known ||
      !overDecimalV2(
        v["mode"] === "total_estimated_exposure" ? after : (v["estimate"] as string),
        v["limit"] as string,
      ))
  );
}
