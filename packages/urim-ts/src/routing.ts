/** Shared data policy; no runtime client dependency. */
import type { ResolvedDefinition } from "./decision-definition.ts";
import type { RoutingPolicy } from "./routing-policy.ts";
import { featureHeaders, validCapability, type CompileOptions } from "./request.ts";
import type { MetricCutoff, DecisionError, JsonValue, RoutingTrace } from "./decision-types.ts";
import { isFailureReason, type FailureReason } from "./errors.ts";
import { isRecord } from "./camps/shared.ts";
import { isJsonValue, isUnitInterval } from "./validation.ts";
import { validQuality } from "./quality.ts";
import { validCostPolicy } from "./cost.ts";
export type RoutingTarget = Omit<CompileOptions, "acceptance" | "captureRaw"> & {
  readonly tierId: string;
  readonly quality?: readonly MetricCutoff[];
  readonly timeoutMs?: number;
};
const policyKeys = new Set(["targets", "on", "skipUnsupported", "acceptance", "captureRaw", "cost", "selection"]);
const targetKeys = new Set(["tierId", "capability", "endpoint", "apiVersion", "featureHeaders", "quality", "timeoutMs"]);

function validTarget(value: unknown): value is RoutingTarget {
  if (!isRecord(value) || Object.keys(value).some(key => !targetKeys.has(key))) return false;

  const { tierId, capability, endpoint, apiVersion, featureHeaders: headers, timeoutMs, quality } = value;
  if (typeof tierId !== "string" || !tierId) return false;
  if (capability !== null && !validCapability(capability)) return false;
  if (endpoint != null && typeof endpoint !== "string") return false;
  if (apiVersion != null && typeof apiVersion !== "string") return false;
  if (headers !== undefined && featureHeaders(headers) === null) return false;
  if (timeoutMs !== undefined && (typeof timeoutMs !== "number" || timeoutMs <= 0)) return false;

  return quality === undefined || (Array.isArray(quality) && quality.every(rule =>
    isRecord(rule) &&
    Object.keys(rule).length === 3 &&
    typeof rule.questionId === "string" &&
    (rule.metric === "native_confidence" || rule.metric === "binary_margin_v1") &&
    (rule.cutoff === null || isUnitInterval(rule.cutoff))
  ));
}

export function validRoutingData(value: unknown): value is RoutingPolicy {
  if (!isRecord(value) || !isJsonValue(value) || Object.keys(value).some(key => !policyKeys.has(key))) return false;

  const { targets, on, selection, skipUnsupported, captureRaw, acceptance, cost } = value;
  if (!Array.isArray(targets) || !targets.every(validTarget)) return false;
  const ids = new Set(targets.map(target => target.tierId));
  if (ids.size !== targets.length) return false;
  if (on !== undefined && (!Array.isArray(on) || new Set(on).size !== on.length || !on.every(isFailureReason)))
    return false;
  if (selection !== undefined && ((on?.length ?? 0) > 0 || !validSelection(selection, ids))) return false;

  return (
    (cost === undefined || validCostPolicy(cost)) &&
    (skipUnsupported === undefined || typeof skipUnsupported === "boolean") &&
    (captureRaw === undefined || typeof captureRaw === "boolean") &&
    (acceptance === undefined || acceptance === "strict" || acceptance === "partial")
  );
}

export function validPolicy(def: ResolvedDefinition, policy: unknown): policy is RoutingPolicy {
  if (!validRoutingData(policy) || policy.targets.length !== def.tiers.length) return false;
  const tiers = new Set(def.tiers.map(tier => tier.id));
  return policy.targets.every(target =>
    tiers.has(target.tierId) && validQuality(def.questions, target.quality ?? [])
  );
}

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
    const reason = step.reason;
    if (!isFailureReason(reason) || reasons.has(reason)) return false;
    reasons.add(reason);
  }
  return true;
}

export function chooseRoute(
  selection: RoutingSelection,
  context: Readonly<Record<string, JsonValue>>,
  eligible: (tierId: string) => boolean,
  skipUnsupported: boolean,
): { trace: RoutingTrace; error?: DecisionError } {
  let matched: RoutingRule | undefined;
  for (const rule of selection.rules) {
    let value: unknown = context;
    for (const field of rule.field.split(".")) {
      if (value === undefined) break;
      if (!record(value)) return invalidContext(rule.field);
      value = Object.hasOwn(value, field) ? value[field] : undefined;
    }
    if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value)))
      return invalidContext(rule.field);
    if (matched === undefined && value !== undefined && value >= rule.atLeast) matched = rule;
  }
  const preferred = matched?.tierId ?? selection.otherwise;
  const skipped: RoutingTrace["skipped"][number][] = [];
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

function invalidContext(field: string): { trace: RoutingTrace; error: DecisionError } {
  return {
    trace: {
      ruleId: null,
      primaryTierId: null,
      skipped: [],
    },
    error: { type: "invalid_input", message: `routingContext field "${field}" must be numeric` },
  };
}
