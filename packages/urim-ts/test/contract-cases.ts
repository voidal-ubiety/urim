import { readFileSync } from "node:fs";
import type { ContractCorpus } from "../../contracts/poc-1/spec.ts";

export const corpus: ContractCorpus = JSON.parse(
  readFileSync(new URL("../../contracts/poc-1/cases.json", import.meta.url), "utf8"),
);

export function contractCase(id: string) {
  const entry = corpus.cases.find((item) => item.id === id);
  if (!entry) throw new Error(`Missing contract case: ${id}`);
  return entry;
}
