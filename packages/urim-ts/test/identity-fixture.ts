import * as u from "../src/index.ts";
import { JEV } from "./fixtures.ts";
export function identityFixture() {
  const definition = u.defineResolvedDecision({
    contract: "identity@1.0.0",
    tiers: [JEV],
    input: { parse: (value) => ({ ok: true as const, value }), toJSONSchema: () => ({ type: "object" }) },
    questions: [
      {
        id: "10",
        kind: "binary",
        instructions: "First?",
        criteria: null,
      },
      {
        id: "2",
        kind: "binary",
        instructions: "Second?",
        criteria: null,
      },
    ],
  });
  const capability: u.CapabilityProfile = {
    id: "synthetic",
    revision: "1",
    profile: "urim/poc-1",
    adapterRevision: "urim/request-1",
    provider: JEV.provider,
    family: JEV.camp,
    model: "jev-1.14.0",
    endpoint: "https://example.invalid/v1/systemone",
    apiVersion: null,
    featureHeaders: {},
    support: "supported",
    questionKinds: ["binary"],
    maxQuestions: 10,
    maxChoiceOptions: 10,
    maxOrdinalLevels: 10,
    sources: ["https://example.invalid/synthetic"],
  };
  const policy: u.RoutingPolicy = {
    targets: [
      {
        tierId: JEV.id,
        capability,
        endpoint: capability.endpoint,
      },
    ],
    on: ["timeout", "provider_unavailable"],
  };
  const calls: u.CompiledRequest[] = [];
  const adapter: u.DecisionAdapter & {
    revision: string;
  } = {
    provider: "*",
    revision: "synthetic-1",
    async sendCompiled(c) {
      calls.push(c);
      return {
        status: 200,
        headers: {},
        latencyMs: 0,
        body: {
          model: c.request.model,
          usage: { input_tokens: 1, output_tokens: 1 },
          answers: { "10": { type: "noul", noul: 0.9 }, "2": { type: "noul", noul: 0.8 } },
        },
      };
    },
  };
  const deps = { adapters: [adapter], hookIds: { input: "fixture/input-1" } };
  return {
    definition,
    policy,
    adapter,
    calls,
    deps,
  };
}
