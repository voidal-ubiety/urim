import type { DecisionResult } from "./decision-types.ts";
import { ErrorCode } from "./errors.ts";

export type DecisionEvent = "urim.attempt" | "urim.skip" | "urim.fallback";
export type EventFields = Readonly<Record<string, string | number | boolean>>;
export type ObserveDecision = (name: DecisionEvent, fields: EventFields) => void;
export type DecisionWork<Result extends DecisionResult> = (observe?: ObserveDecision) => Promise<Result>;

export interface DecisionTelemetry {
  run<Result extends DecisionResult>(decide: DecisionWork<Result>): Promise<Result>;
}

const errorCodes = new Set<string>(Object.values(ErrorCode));

export function telemetryErrorCode(value: string): string {
  return errorCodes.has(value) ? value : "unknown_error";
}
