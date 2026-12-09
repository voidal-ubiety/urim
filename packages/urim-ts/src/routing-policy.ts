import { invalidDefinition, type FailureReason } from "./errors.ts";
import { deepFreeze } from "./freeze.ts";
import { validSelection, type RoutingSelection, type RoutingTarget } from "./routing.ts";
import { isRecord } from "./camps/shared.ts";
import { jsonV2 } from "./envelope-reader.ts";
import type { CostPolicyV2 } from "./decision-types.ts";

export type RoutingPolicy = {
    readonly targets: readonly RoutingTarget[];
    readonly on?: readonly FailureReason[];
    readonly skipUnsupported?: boolean;
    readonly acceptance?: 'strict' | 'partial';
    readonly captureRaw?: boolean;
    readonly cost?: CostPolicyV2;
    readonly selection?: RoutingSelection;
};

function invalid(message: string): never {
  throw invalidDefinition([{ path: "routing", message }]);
}

function fromJSON(value: unknown): RoutingPolicy {
  const policyKeys = ["targets", "on", "skipUnsupported", "acceptance", "captureRaw", "cost", "selection"];
  const targetKeys = ["tierId", "capability", "endpoint", "apiVersion", "featureHeaders", "quality", "timeoutMs"];
  if (!isRecord(value) || !jsonV2(value) || Object.keys(value).some(key => !policyKeys.includes(key)) ||
      !Array.isArray(value.targets) || value.targets.some(target =>
        !isRecord(target) || typeof target.tierId !== "string" || Object.keys(target).some(key => !targetKeys.includes(key)))) {
    return invalid("Expected a routing policy object with scoped targets");
  }
  const tierIds = new Set<string>(value.targets.map(target => target.tierId));
  if (tierIds.size !== value.targets.length) return invalid("Duplicate routing target");
  if (value.selection !== undefined && !validSelection(value.selection, tierIds)) {
    return invalid("Invalid routing rules, fallback, or target references");
  }
  return deepFreeze(structuredClone(value)) as RoutingPolicy;
}

export const RoutingPolicy = Object.freeze({ fromJSON });
