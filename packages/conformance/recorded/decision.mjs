import { readFileSync } from "node:fs";
import { Choice, defineDecision, Noul, Provider } from "@voidal-ubiety/urim";

export const routing = JSON.parse(readFileSync(new URL("./routing.json", import.meta.url), "utf8"));

const input = {
  parse(value) {
    if (typeof value?.text === "string") return { ok: true, value };
    return { ok: false, issues: [{ path: "text", message: "Expected a ticket" }] };
  },
  toJSONSchema: () => ({
    type: "object",
    properties: { text: { type: "string" } },
    required: ["text"],
  }),
};

const team = Choice({
  id: "team",
  instructions: "Choose the team.",
  options: [
    { id: "billing", description: "Payments and invoices" },
    { id: "technical", description: "Application or integration problems" },
    { id: "fraud", description: "Suspected fraudulent activity" },
  ],
});
const urgent = Noul({ id: "urgent", instructions: "Does the ticket need urgent handling?" });

export const decision = defineDecision({
  contract: "support.triage",
  input,
  questions: [team, urgent],
  tiers: [{ provider: Provider.TypeSafe, model: "jev-latest" }],
});
