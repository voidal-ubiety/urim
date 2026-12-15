/** Shared JSON and numeric constraints for requests, policies and retained records. */
import { isRecord } from "./camps/shared.ts";

export const oneOf = (v: unknown, choices: readonly string[]): v is string =>
  typeof v === "string" && choices.includes(v);
export const isUnitInterval = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;
export const isCount = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
export const binaryMargin = (p: number): number => Math.floor(Math.abs(2 * p - 1) * 1e12 + 0.5) / 1e12;
/** Defensive in-memory JSON depth bound: 64 for inputs, 128 for a frame containing retained raw input. */
export function isJsonValue(v: unknown, maxDepth = 64, ancestors = new Set<object>(), depth = 0): boolean {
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
  // Snapshotting drops hidden properties. Array length is the only implicit member.
  const ok = Object.entries(ds).every(([key, descriptor]) =>
    (descriptor.enumerable || (Array.isArray(v) && key === "length")) &&
    Object.hasOwn(descriptor, "value") &&
    isJsonValue(descriptor.value, maxDepth, ancestors, depth + 1)
  );
  ancestors.delete(v);
  return ok;
}
