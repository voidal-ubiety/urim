/** Pure one-call estimated exposure. No actual billing, refunds, private ledger or I/O. */
import type { CompiledRequest, CostPolicy, DecisionCostEstimate, CostTrace } from "./decision-types.ts";
import { estimateInputTokens } from "./plan.ts";
import { isCount, oneOf } from "./validation.ts";
import { isRecord } from "./camps/shared.ts";

// Canonical decimal strings let 0.1 + 0.2 equal 0.3 without a permissive float tolerance.
const parts = (s: string): [bigint, number] => {
  const [a, b = ""] = s.split(".");
  return [BigInt(a! + b), b.length];
};
const formatUnits = (n: bigint, scale: number): string => {
  let s = n.toString().padStart(scale + 1, "0");
  if (scale) s = s.slice(0, -scale) + "." + s.slice(-scale);
  return s.includes(".") ? s.replace(/0+$/, "").replace(/\.$/, "") : s;
};
export function decimal(n: number): string {
  const [mantissa, exp = "0"] = String(n).split("e"),
    [a, b = ""] = mantissa!.split(".");
  const scale = b.length - Number(exp),
    units = BigInt(a! + b);
  return scale < 0 ? formatUnits(units * 10n ** BigInt(-scale), 0) : formatUnits(units, scale);
}
export function addDecimal(a: string, b: string): string {
  const [x, m] = parts(a),
    [y, n] = parts(b),
    s = Math.max(m, n);
  return formatUnits(x * 10n ** BigInt(s - m) + y * 10n ** BigInt(s - n), s);
}
export function overDecimal(a: string, b: string): boolean {
  const [x, m] = parts(a),
    [y, n] = parts(b),
    s = Math.max(m, n);
  return x * 10n ** BigInt(s - m) > y * 10n ** BigInt(s - n);
}
export const isDecimal = (s: unknown): s is string =>
  typeof s === "string" && s.length <= 1024 && /^(?:0|[1-9][0-9]*)(?:\.[0-9]*[1-9])?$/.test(s);
const money = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

const priceFields = new Set(["currency", "perCall", "perMInputTokens", "perMOutputTokens", "source"]);
const tableFields = new Set(["id", "asOf", "url", "entries"]);

function validPriceEntry(entry: unknown): boolean {
  if (!isRecord(entry) || Object.keys(entry).some(key => !priceFields.has(key))) return false;

  return (
    typeof entry.currency === "string" &&
    entry.currency.length > 0 &&
    (!Object.hasOwn(entry, "source") || entry.source === null || typeof entry.source === "string") &&
    (!Object.hasOwn(entry, "perCall") || money(entry.perCall)) &&
    ["perMInputTokens", "perMOutputTokens"].every(
      key => !Object.hasOwn(entry, key) || entry[key] === null || money(entry[key]),
    )
  );
}

export function validCostPolicy(cost: unknown): cost is CostPolicy {
  if (
    !isRecord(cost) ||
    !Object.keys(cost).every(key => ["mode", "maxCost", "currency", "prices"].includes(key)) ||
    !oneOf(cost.mode, ["per_attempt_estimate", "total_estimated_exposure"]) ||
    !money(cost.maxCost) ||
    typeof cost.currency !== "string" ||
    !cost.currency
  ) {
    return false;
  }

  const table = cost.prices;
  if (table == null) return true;

  return (
    isRecord(table) &&
    Object.keys(table).every(key => tableFields.has(key)) &&
    ["id", "asOf", "url"].every(key => typeof table[key] === "string" && !!table[key]) &&
    isRecord(table.entries) &&
    Object.values(table.entries).every(validPriceEntry)
  );
}

export function estimateDecisionCost(c: CompiledRequest, p: CostPolicy): DecisionCostEstimate {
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
      estimate: decimal(entry.perCall),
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
    [n, scale] = parts(decimal(entry.perMInputTokens));
  return {
    ...base,
    inputBytes,
    estimate: formatUnits(n * BigInt(inputBytes), scale + 6),
    source: "estimated_pre_call",
    reason: null,
  };
}
export type ExposureState = {
  readonly reserved: string;
  readonly unknown: number;
};
export function admitCost(p: CostPolicy, e: DecisionCostEstimate, state: ExposureState): boolean {
  return (
    e.estimate === null ||
    !overDecimal(
      p.mode === "total_estimated_exposure" ? addDecimal(state.reserved, e.estimate) : e.estimate,
      decimal(p.maxCost),
    )
  );
}
export function costTrace(
  p: CostPolicy,
  e: DecisionCostEstimate,
  state: ExposureState,
  started: boolean,
): CostTrace {
  return {
    ...e,
    mode: p.mode,
    currency: p.currency,
    limit: decimal(p.maxCost),
    reservedBefore: state.reserved,
    reservedAfter:
      started && e.estimate !== null ? addDecimal(state.reserved, e.estimate) : state.reserved,
    unknownBefore: state.unknown,
    unknownAfter: state.unknown + (started && e.estimate === null ? 1 : 0),
    billing: started ? "unknown" : "not_dispatched",
  };
}
/** Checks arithmetic/provenance shape only; no claim that an execution or price was truthful. */
export function costTraceOK(v: unknown): boolean {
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
    !oneOf(v["mode"], ["per_attempt_estimate", "total_estimated_exposure"]) ||
    typeof v["currency"] !== "string" ||
    !v["currency"] ||
    !["limit", "reservedBefore", "reservedAfter"].every((k) => isDecimal(v[k])) ||
    !isCount(v["unknownBefore"]) ||
    !isCount(v["unknownAfter"]) ||
    !oneOf(v["billing"], ["unknown", "not_dispatched"])
  )
    return false;
  const known = v["estimate"] !== null,
    started = v["billing"] === "unknown";
  if (
    known
      ? !isDecimal(v["estimate"]) ||
        !oneOf(v["source"], ["per_call", "estimated_pre_call"]) ||
        v["reason"] !== null
      : v["source"] !== null ||
        !oneOf(v["reason"], ["missing_price", "currency_mismatch", "unknown_input_price"])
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
    (v["inputBytes"] !== null && !isCount(v["inputBytes"]))
  )
    return false;
  if ((known && table === null) || (v["source"] === "estimated_pre_call" && v["inputBytes"] === null))
    return false;
  const before = v["reservedBefore"] as string,
    after = started && known ? addDecimal(before, v["estimate"] as string) : before;
  return (
    v["reservedAfter"] === after &&
    v["unknownAfter"] === v["unknownBefore"] + (started && !known ? 1 : 0) &&
    (!started ||
      !known ||
      !overDecimal(
        v["mode"] === "total_estimated_exposure" ? after : (v["estimate"] as string),
        v["limit"] as string,
      ))
  );
}
