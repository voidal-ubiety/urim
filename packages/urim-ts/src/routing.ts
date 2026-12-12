/** Shared data policy; no runtime client dependency. */
import type { DefinitionV2 } from "./decision-definition.ts";
import type { RoutingPolicy } from "./routing-policy.ts";
import type { CompileOptionsV2 } from "./request.ts";
import type { MetricCutoffV2, ErrorV2, JsonV2, RoutingTraceV2 } from "./decision-types.ts";
import { isFailureReason, type FailureReason } from "./errors.ts";
import { jsonV2 } from "./envelope-reader.ts";
import { validQualityV2 } from "./quality.ts";
import { validCostPolicyV2 } from "./cost.ts";
export type RoutingTarget = Omit<CompileOptionsV2, "acceptance" | "captureRaw"> & {
  readonly tierId: string;
  readonly quality?: readonly MetricCutoffV2[];
  readonly timeoutMs?: number;
};
export const validPolicy = (def: DefinitionV2<any>, p: RoutingPolicy): boolean =>
  jsonV2(p) &&
  p !== null &&
  typeof p === "object" &&
  Object.keys(p).every((k) =>
    ["targets", "on", "skipUnsupported", "acceptance", "captureRaw", "cost", "selection"].includes(k),
  ) &&
  Array.isArray(p.targets) &&
  p.targets.length === def.tiers.length &&
  new Set(p.targets.map((t) => t?.tierId)).size === p.targets.length &&
  p.targets.every(
    (t) =>
      t &&
      typeof t === "object" &&
      Object.keys(t).every((k) =>
        ["tierId", "capability", "endpoint", "apiVersion", "featureHeaders", "quality", "timeoutMs"].includes(
          k,
        ),
      ) &&
      (t.timeoutMs === undefined ||
        (typeof t.timeoutMs === "number" && Number.isFinite(t.timeoutMs) && t.timeoutMs > 0)) &&
      def.tiers.some((tier) => tier.id === t.tierId) &&
      validQualityV2(def.questions, t.quality === undefined ? [] : t.quality),
  ) &&
  (p.on === undefined ||
    (Array.isArray(p.on) && new Set(p.on).size === p.on.length && p.on.every(isFailureReason))) &&
  (p.selection === undefined ||
    ((p.on?.length ?? 0) === 0 && validSelection(p.selection, new Set(def.tiers.map((t) => t.id))))) &&
  (p.cost === undefined || validCostPolicyV2(p.cost)) &&
  (p.skipUnsupported === undefined || typeof p.skipUnsupported === "boolean") &&
  (p.captureRaw === undefined || typeof p.captureRaw === "boolean") &&
  (p.acceptance === undefined || ["strict", "partial"].includes(p.acceptance));

export type RoutingRule = {
  readonly id: string;
  readonly field: string;
  readonly atLeast: number;
  readonly tierId: string;
};
export type RoutingFallback = { readonly reason: FailureReason; readonly tierId: string };
export type RoutingSelection = {
  readonly rules: readonly RoutingRule[];
  readonly otherwise: string;
  readonly onFailure: readonly RoutingFallback[];
};

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const exactKeys = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const validPath = (value: unknown): value is string =>
  typeof value === "string" && value.split(".").every((part) => part.length > 0 && part === part.trim());

export function validSelection(value: unknown, tierIds: ReadonlySet<string>): value is RoutingSelection {
  if (
    !record(value) ||
    !exactKeys(value, ["rules", "otherwise", "onFailure"]) ||
    typeof value.otherwise !== "string" ||
    !tierIds.has(value.otherwise) ||
    !Array.isArray(value.rules) ||
    !Array.isArray(value.onFailure)
  )
    return false;
  const ids = new Set<string>(),
    fields = new Set<string>(),
    reasons = new Set<FailureReason>();
  for (const rule of value.rules) {
    if (
      !record(rule) ||
      !exactKeys(rule, ["id", "field", "atLeast", "tierId"]) ||
      typeof rule.id !== "string" ||
      !rule.id.trim() ||
      ids.has(rule.id) ||
      !validPath(rule.field) ||
      typeof rule.atLeast !== "number" ||
      !Number.isFinite(rule.atLeast) ||
      typeof rule.tierId !== "string" ||
      !tierIds.has(rule.tierId)
    )
      return false;
    ids.add(rule.id);
    fields.add(rule.field);
  }
  if (
    [...fields].some((field) => {
      const parts = field.split(".");
      return parts.slice(1).some((_, index) => fields.has(parts.slice(0, index + 1).join(".")));
    })
  )
    return false;
  for (const step of value.onFailure) {
    if (
      !record(step) ||
      !exactKeys(step, ["reason", "tierId"]) ||
      typeof step.tierId !== "string" ||
      !tierIds.has(step.tierId)
    )
      return false;
    const reason = step.reason as ErrorV2["type"];
    if (!isFailureReason(reason) || reasons.has(reason)) return false;
    reasons.add(reason);
  }
  return true;
}

export function chooseRoute(
  selection: RoutingSelection,
  context: Readonly<Record<string, JsonV2>>,
  eligible: (tierId: string) => boolean,
  skipUnsupported: boolean,
): { trace: RoutingTraceV2; error?: ErrorV2 } {
  let matched: RoutingRule | undefined;
  for (const rule of selection.rules) {
    let value: JsonV2 | undefined = context;
    for (const field of rule.field.split(".")) {
      if (value === undefined) break;
      if (!record(value)) return invalidContext(rule.field);
      value = Object.hasOwn(value, field) ? (value[field] as JsonV2) : undefined;
    }
    if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value)))
      return invalidContext(rule.field);
    if (matched === undefined && value !== undefined && value >= rule.atLeast) matched = rule;
  }
  const preferred = matched?.tierId ?? selection.otherwise;
  const skipped: RoutingTraceV2["skipped"][number][] = [];
  for (const tierId of new Set(skipUnsupported ? [preferred, selection.otherwise] : [preferred])) {
    if (eligible(tierId))
      return {
        trace: {
          ruleId: matched?.id ?? null,
          primaryTierId: tierId,
          skipped,
        },
      };
    skipped.push({ tierId, reason: "unsupported" });
  }
  return {
    trace: {
      ruleId: matched?.id ?? null,
      primaryTierId: null,
      skipped,
    },
    error: { type: "invalid_definition", message: "no eligible initial routing target" },
  };
}

function invalidContext(field: string): { trace: RoutingTraceV2; error: ErrorV2 } {
  return {
    trace: {
      ruleId: null,
      primaryTierId: null,
      skipped: [],
    },
    error: { type: "invalid_input", message: `routingContext field "${field}" must be numeric` },
  };
}
