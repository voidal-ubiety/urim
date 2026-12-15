import { invalidDefinition, type FailureReason } from "./errors.ts";
import { deepFreeze } from "./freeze.ts";
import { validRoutingData, type RoutingSelection, type RoutingTarget } from "./routing.ts";
import type { CostPolicy } from "./decision-types.ts";

export type RoutingPolicy = {
  readonly targets: readonly RoutingTarget[];
  readonly on?: readonly FailureReason[];
  readonly skipUnsupported?: boolean;
  readonly acceptance?: "strict" | "partial";
  readonly captureRaw?: boolean;
  readonly cost?: CostPolicy;
  readonly selection?: RoutingSelection;
};

function fromJSON(value: unknown): RoutingPolicy {
  if (!validRoutingData(value))
    throw invalidDefinition([{ path: "routing", message: "Invalid routing policy or scoped target" }]);

  return deepFreeze(structuredClone(value));
}

export const RoutingPolicy = Object.freeze({ fromJSON });
