// Exercise every zero-argument HTTP adapter factory, including compiled-only adapters.
import * as mod from "../src/adapters/index.ts";

type Factory = (typeof mod)[keyof typeof mod];
const factories = Object.entries(mod).filter(
  (entry): entry is [string, Extract<Factory, () => unknown>] =>
    typeof entry[1] === "function" && entry[1].length === 0,
);
export const shippedAdapterNames = factories.map(([name]) => name);
export const shippedAdapters = () => factories.map(([, factory]) => factory());
