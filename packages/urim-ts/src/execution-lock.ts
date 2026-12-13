/** Versioned public execution identity. Declarations bind configuration, not callback semantics. */
import { defineDecisionV2, type DefinitionV2 } from "./decision-definition.ts";
import { validPolicy } from "./routing.ts";
import type { RoutingPolicy } from "./routing-policy.ts";
import { compileRequestV2 } from "./request.ts";
import { descriptorHashFor } from "./lock.ts";
import { canonicalize, sha256 } from "./canonical.ts";
import { deepFreeze } from "./freeze.ts";
import { prettyCanonical } from "./pretty.ts";
import { jsonV2 } from "./envelope-reader.ts";
import { UrimError, type Issue } from "./errors.ts";
import type { SchemaAdapter } from "./types.ts";
export type HookIds = Partial<
  Record<"input" | "prepare" | "onSettled" | "onHookError" | "clock" | "transport", string>
>;
export type RuntimeBindingsV2 = {
  readonly adapters: readonly {
    readonly provider: string;
    readonly revision?: string;
  }[];
  readonly hookIds?: HookIds;
  readonly hooks?: readonly ("onSettled" | "onHookError" | "clock" | "transport")[];
  readonly deadlineMs?: number;
};
export type EmittedV2 = {
  readonly document: Readonly<Record<string, unknown>>;
  readonly json: string;
  readonly hash: string;
  readonly limitations: readonly string[];
};
export type ExecutionLock = {
  readonly lock: 2;
  readonly contract: {
    readonly id: string;
    readonly hash: string;
  };
  readonly execution: Readonly<Record<string, unknown>>;
};
export type LockParseV2 =
  | {
      readonly ok: true;
      readonly lock: ExecutionLock;
    }
  | {
      readonly ok: false;
      readonly issues: readonly Issue[];
    };
export const BEHAVIORS_V2 = Object.freeze({
  hash: "urim/canonical-json-1",
  request: "urim/request-1",
  response: "urim/response-2",
  metric: "binary_margin_v1/provider_unspecified",
  quality: "urim/quality-1",
  routing: "urim/routing-1",
  cost: "urim/cost-1",
  deadline: "urim/deadline-1",
});
const hookKeys = ["input", "prepare", "onSettled", "onHookError", "clock", "transport"] as const;
function bad(message: string): never {
  throw new UrimError("lock_violation", message);
}
const record = (x: unknown): x is Record<string, unknown> =>
  x !== null && typeof x === "object" && !Array.isArray(x);
const hash = (x: unknown): x is string => typeof x === "string" && /^sha256:[a-f0-9]{64}$/.test(x);
const keys = (x: Record<string, unknown>, allowed: readonly string[]) =>
  Object.keys(x).every((k) => allowed.includes(k)) && allowed.every((k) => Object.hasOwn(x, k));
/** Snapshot before invoking schema code; never run parse/prepare or perform I/O. */
export function captureExecutionV2<I>(
  definition: DefinitionV2<I>,
  policyIn: RoutingPolicy,
  bindingsIn: RuntimeBindingsV2,
) {
  const def = defineDecisionV2(definition);
  if (!validPolicy(def, policyIn))
    throw new UrimError("invalid_definition", "invalid explicit V2 routing or metric policy");
  const policy = deepFreeze(structuredClone(policyIn)),
    bindings = deepFreeze(structuredClone(bindingsIn));
  if (
    !jsonV2(bindings) ||
    !Array.isArray(bindings.adapters) ||
    bindings.adapters.some(
      (a) =>
        !a ||
        typeof a.provider !== "string" ||
        !a.provider ||
        (a.revision !== undefined && (typeof a.revision !== "string" || !a.revision)),
    ) ||
    (bindings.deadlineMs !== undefined &&
      !(Number.isFinite(bindings.deadlineMs) && bindings.deadlineMs > 0)) ||
    (bindings.hooks !== undefined &&
      (!Array.isArray(bindings.hooks) ||
        new Set(bindings.hooks).size !== bindings.hooks.length ||
        bindings.hooks.some(
          (k) => !["onSettled", "onHookError", "clock", "transport"].includes(k),
        ))) ||
    Object.keys(bindings).some(
      (k) => !["adapters", "hookIds", "hooks", "deadlineMs"].includes(k),
    ) ||
    bindings.adapters.some((a) =>
      Object.keys(a).some((k) => !["provider", "revision"].includes(k)),
    ) ||
    (bindings.hookIds !== undefined &&
      (!record(bindings.hookIds) ||
        Object.keys(bindings.hookIds).some(
          (k) => !hookKeys.includes(k as (typeof hookKeys)[number]),
        )))
  )
    bad("invalid execution bindings");
  const required: readonly string[] = [
    "input",
    ...(def.prepare === undefined ? [] : ["prepare"]),
    ...(bindings.hooks ?? []),
  ];
  const hooks: Record<string, string | null> = {},
    limitations: string[] = [];
  for (const k of hookKeys) {
    const id = bindings.hookIds?.[k];
    if (id !== undefined && (typeof id !== "string" || !id.trim() || !required.includes(k)))
      bad(`invalid or unused callback identity: ${k}`);
    hooks[k] = required.includes(k) ? (id ?? null) : null;
    if (required.includes(k) && id === undefined) limitations.push(`unbound callback: ${k}`);
  }
  const schema: unknown = structuredClone(def.input.toJSONSchema());
  if (!jsonV2(schema)) throw new UrimError("invalid_definition", "invalid input schema JSON");
  const identity: SchemaAdapter<unknown> = {
    parse: (value) => ({ ok: true, value }),
    toJSONSchema: () => schema,
  };
  const imageBinding = def.imageField === undefined ? {} : { imageField: def.imageField };
  const probe = defineDecisionV2({
    contract: def.contract,
    tiers: def.tiers,
    questions: def.questions,
    input: identity,
    ...imageBinding,
  });
  const probeState =
    def.imageField === undefined ? {} : { [def.imageField]: "data:image/png;base64,iVBORw0KGgo=" };
  const pins = def.tiers.map((t) => {
    const descriptorHash = descriptorHashFor(t);
    const adapter =
      bindings.adapters.find((a) => a.provider === t.provider) ??
      bindings.adapters.find((a) => a.provider === "*");
    if (descriptorHash === null) limitations.push(`unbound descriptor: ${t.id}`);
    if (!adapter?.revision) limitations.push(`unbound adapter: ${t.id}`);
    return {
      tierId: t.id,
      descriptorHash,
      adapter: { provider: adapter?.provider ?? null, revision: adapter?.revision ?? null },
    };
  });
  // Validate static mapping under reviewed capabilities with an identity parser, not user callbacks.
  const targets = def.tiers.map((t) => {
    const target = policy.targets.find((x) => x.tierId === t.id)!;
    const { tierId: _id, quality: _quality, timeoutMs: _timeout, ...options } = target;
    const c = compileRequestV2(probe, t.id, probeState, {
      ...options,
      acceptance: policy.acceptance ?? "strict",
      captureRaw: policy.captureRaw ?? false,
    });
    if (!c.ok && !policy.skipUnsupported)
      throw new UrimError(c.error.type as "invalid_definition", c.error.message);
    return {
      ...target,
      endpoint: target.endpoint ?? null,
      apiVersion: target.apiVersion ?? null,
      featureHeaders: Object.fromEntries(
        Object.entries(target.featureHeaders ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
      ),
      quality: target.quality ?? [],
      timeoutMs: target.timeoutMs ?? null,
    };
  });
  const document = deepFreeze({
    urimContract: 2,
    profile: "urim/poc-1",
    contract: def.contract,
    ...imageBinding,
    input: schema,
    tiers: def.tiers,
    questions: def.questions,
    policy: {
      targets,
      on: [...(policy.on ?? [])].sort(),
      skipUnsupported: policy.skipUnsupported ?? false,
      acceptance: policy.acceptance ?? "strict",
      captureRaw: policy.captureRaw ?? false,
      cost:
        policy.cost === undefined ? null : { ...policy.cost, prices: policy.cost.prices ?? null },
      ...(policy.selection === undefined ? {} : { selection: policy.selection }),
    },
    behaviors: BEHAVIORS_V2,
    bindings: { hooks, deadlineMs: bindings.deadlineMs ?? null },
    pins,
    limitations,
  });
  const json = canonicalize(document);
  return {
    def,
    policy,
    schema,
    emitted: deepFreeze({
      document,
      json,
      hash: sha256(json),
      limitations,
    }),
  };
}
export function emitV2<I>(
  def: DefinitionV2<I>,
  policy: RoutingPolicy,
  bindings: RuntimeBindingsV2,
): EmittedV2 {
  return captureExecutionV2(def, policy, bindings).emitted;
}
export function createExecutionLock(emitted: EmittedV2): ExecutionLock {
  if (
    emitted.limitations.length ||
    !Array.isArray(emitted.document["limitations"]) ||
    emitted.document["limitations"].length ||
    emitted.json !== canonicalize(emitted.document) ||
    emitted.hash !== sha256(emitted.json)
  )
    bad("cannot lock an unbound or corrupt execution");
  const lock = {
    lock: 2 as const,
    contract: { id: emitted.document["contract"] as string, hash: emitted.hash },
    execution: emitted.document,
  };
  const r = parseExecutionLock(lock);
  if (!r.ok) bad(r.issues.map((i) => i.message).join("; "));
  return deepFreeze(structuredClone(lock));
}
/** Strict versioned reader. Runtime admission additionally compares against current registered code. */
export function parseExecutionLock(value: unknown): LockParseV2 {
  try {
    if (
      !jsonV2(value) ||
      !record(value) ||
      !keys(value, ["lock", "contract", "execution"]) ||
      value["lock"] !== 2
    )
      bad("unsupported or invalid lock format (expected 2)");
    const c = value["contract"],
      d = value["execution"];
    if (
      !record(c) ||
      !keys(c, ["id", "hash"]) ||
      typeof c["id"] !== "string" ||
      !c["id"] ||
      !hash(c["hash"]) ||
      !record(d) ||
      !keys(d, [
        "urimContract",
        "profile",
        "contract",
        "input",
        "tiers",
        "questions",
        "policy",
        "behaviors",
        "bindings",
        "pins",
        "limitations",
        ...(Object.hasOwn(d, "imageField") ? ["imageField"] : []),
      ]) ||
      d["urimContract"] !== 2 ||
      d["profile"] !== "urim/poc-1" ||
      d["contract"] !== c["id"] ||
      sha256(canonicalize(d)) !== c["hash"] ||
      canonicalize(d["behaviors"]) !== canonicalize(BEHAVIORS_V2) ||
      !Array.isArray(d["limitations"]) ||
      d["limitations"].length
    )
      bad("invalid or unsupported execution document/hash");
    const b = d["bindings"];
    if (
      !record(b) ||
      !keys(b, ["hooks", "deadlineMs"]) ||
      !record(b["hooks"]) ||
      !keys(b["hooks"], hookKeys) ||
      typeof b["hooks"]["input"] !== "string" ||
      !b["hooks"]["input"].trim() ||
      Object.values(b["hooks"]).some((v) => v !== null && (typeof v !== "string" || !v.trim())) ||
      (b["deadlineMs"] !== null &&
        !(
          typeof b["deadlineMs"] === "number" &&
          Number.isFinite(b["deadlineMs"]) &&
          b["deadlineMs"] > 0
        ))
    )
      bad("invalid execution bindings");
    const identity: SchemaAdapter<unknown> = {
      parse: (v) => ({ ok: true, value: v }),
      toJSONSchema: () => d["input"],
    };
    const def = defineDecisionV2({
      contract: c["id"],
      ...(Object.hasOwn(d, "imageField") ? { imageField: d["imageField"] as string } : {}),
      tiers: d["tiers"] as DefinitionV2["tiers"],
      questions: d["questions"] as DefinitionV2["questions"],
      input: identity,
    });
    if (
      !Array.isArray(d["pins"]) ||
      d["pins"].length !== def.tiers.length ||
      d["pins"].some(
        (p, i) =>
          !record(p) ||
          !keys(p, ["tierId", "descriptorHash", "adapter"]) ||
          p["tierId"] !== def.tiers[i]!.id ||
          !hash(p["descriptorHash"]) ||
          !record(p["adapter"]) ||
          !keys(p["adapter"], ["provider", "revision"]) ||
          !Object.values(p["adapter"]).every((v) => typeof v === "string" && v.length > 0),
      )
    )
      bad("invalid execution pins");
    const p = d["policy"];
    const policyKeys = ["targets", "on", "skipUnsupported", "acceptance", "captureRaw", "cost"];
    if (record(p) && Object.hasOwn(p, "selection")) policyKeys.push("selection");
    if (!record(p) || !keys(p, policyKeys) || !Array.isArray(p["targets"]))
      bad("invalid execution policy");
    const restored = {
      ...p,
      ...(p["cost"] === null ? {} : { cost: p["cost"] }),
      targets: p["targets"].map((t: Record<string, unknown>) => {
        const out = { ...t };
        for (const k of ["endpoint", "timeoutMs"]) if (out[k] === null) delete out[k];
        return out;
      }),
    };
    if (p["cost"] === null) delete (restored as Record<string, unknown>)["cost"];
    if (
      p["targets"].some(
        (t: unknown) =>
          !record(t) ||
          !keys(t, [
            "tierId",
            "capability",
            "endpoint",
            "apiVersion",
            "featureHeaders",
            "quality",
            "timeoutMs",
          ]),
      )
    )
      bad("invalid normalized target");
    if (!validPolicy(def, restored as unknown as RoutingPolicy)) bad("invalid execution policy");
    return { ok: true, lock: deepFreeze(structuredClone(value)) as ExecutionLock };
  } catch {
    return {
      ok: false,
      issues: [{ path: "lock", message: "invalid, corrupt, unbound or unsupported V2 lock" }],
    };
  }
}
export function validateExecutionLock(lock: unknown, emitted: EmittedV2): void {
  const r = parseExecutionLock(lock);
  if (
    !r.ok ||
    emitted.limitations.length ||
    r.lock.contract.hash !== emitted.hash ||
    canonicalize(r.lock.execution) !== emitted.json
  )
    bad("lock does not match current execution identity");
}
export function serializeExecutionLock(lock: ExecutionLock): string {
  const r = parseExecutionLock(lock);
  if (!r.ok) bad("refusing to serialize invalid V2 lock");
  return prettyCanonical(r.lock);
}
/** Recheck live selected adapter/descriptor declarations without rerunning schema callbacks. */
export function pinsCurrentV2(
  def: DefinitionV2<any>,
  emitted: EmittedV2,
  adapters: RuntimeBindingsV2["adapters"],
): boolean {
  const pins = def.tiers.map((t) => {
    const a =
      adapters.find((a) => a.provider === t.provider) ?? adapters.find((a) => a.provider === "*");
    return {
      tierId: t.id,
      descriptorHash: descriptorHashFor(t),
      adapter: { provider: a?.provider ?? null, revision: a?.revision ?? null },
    };
  });
  return canonicalize(pins) === canonicalize(emitted.document["pins"]);
}
