// Test helper: the no-argument provider factories `urim/adapters` ships, found by enumeration so tests
// never hard-code a vendor's name (only provider source may name a vendor).
import * as mod from "../src/adapters/index.ts";
import type { Adapter } from "../src/index.ts";

export const shippedAdapterNames: string[] = Object.entries(mod)
  .filter(([, factory]) => typeof factory === "function" && factory.length === 0)
  .map(([name]) => name);
export const shippedAdapters = (): Adapter[] =>
  shippedAdapterNames.map((k) => (mod as unknown as Record<string, () => Adapter>)[k]!());
