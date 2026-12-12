import {
  captureExecutionV2,
  emitV2,
  validateExecutionLock,
  parseExecutionLock,
  pinsCurrentV2,
  type HookIds,
  type RuntimeBindingsV2,
  type ExecutionLock,
  type EmittedV2,
} from "./execution-lock.ts";
import { chooseRoute, type RoutingSelection } from "./routing.ts";
import type { RoutingPolicy } from "./routing-policy.ts";
export type { RoutingTarget } from "./routing.ts";
/** Explicit V2 orchestration with opt-in registered production identity. */
import { defineDecisionV2, type DefinitionV2 } from "./decision-definition.ts";
import { compileRequestV2 } from "./request.ts";
import { buildResultV2, decodeReplyV2 } from "./response.ts";
import { evaluateQualityV2 } from "./quality.ts";
import { isFailureReason, UrimError } from "./errors.ts";
import { requestIdOf } from "./camps/index.ts";
import {
  DESCRIPTORS,
  isCloudflareClefScope,
  isGeminiDecisionsScope,
  isMicrosoftDecisionsScope,
} from "./descriptors.ts";
import { sendOnce } from "./client.ts";
import type { Adapter } from "./testing.ts";
import { telemetryErrorCode, type ObserveDecision } from "./decision-observer.ts";
import type { WireReply, SchemaAdapter } from "./types.ts";
import type {
  AttemptV2,
  CompiledRequestV2,
  ErrorV2,
  DecisionResult,
  ExecutionPlan,
  JsonV2,
  RoutingTraceV2,
  PlanStep,
} from "./decision-types.ts";
import { deepFreeze } from "./freeze.ts";
import { estimateCostV2, admitCostV2, costTraceV2, type ExposureStateV2 } from "./cost.ts";
export type AdapterV2 = Pick<Adapter, "provider" | "credentialEnv"> & {
  readonly revision?: string;
  readonly fallbackCredentialEnv?: string;
  sendCompiled(
    compiled: CompiledRequestV2,
    io: Parameters<Adapter["send"]>[1] & {
      readonly credentialOverride?: boolean;
    },
  ): Promise<WireReply>;
};
export type SettledV2 = {
  readonly settled: "urim/2";
  readonly result: DecisionResult;
};
export type RegistrationV2 = {
  readonly definition: DefinitionV2<any>;
  readonly policy: RoutingPolicy;
  readonly lock: ExecutionLock;
};
export type ClientDepsV2 = {
  readonly hookIds?: HookIds;
  readonly registrations?: readonly RegistrationV2[];
  readonly adapters: readonly AdapterV2[];
  readonly credentials?: Readonly<Record<string, string>>;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly mode?: "dev" | "prod";
  readonly now?: () => number;
  readonly fetch?: typeof fetch;
  readonly deadlineMs?: number;
  readonly onSettled?: (settled: SettledV2) => void | Promise<void>;
  readonly onHookError?: (error: unknown, settled: SettledV2) => void;
};
export type DecideOptionsV2 = {
  readonly signal?: AbortSignal;
  readonly deadlineMs?: number | null;
  readonly routingContext?: Readonly<Record<string, JsonV2>>;
};
export type ClientV2 = {
  emit<I>(def: DefinitionV2<I>, policy: RoutingPolicy): EmittedV2;
  flush(): Promise<void>;
  explain<I>(
    def: DefinitionV2<I>,
    input: I,
    policy: RoutingPolicy,
    opts?: Pick<DecideOptionsV2, "deadlineMs" | "routingContext">,
  ): ExecutionPlan;
  decide<I>(
    def: DefinitionV2<I>,
    input: I,
    policy: RoutingPolicy,
    opts?: DecideOptionsV2,
  ): Promise<DecisionResult>;
};
const asData = (e: UrimError): ErrorV2 => ({
  type: e.type,
  message: e.message,
  ...(e.tier === undefined ? {} : { tier: e.tier }),
  ...(e.requestId === undefined ? {} : { requestId: e.requestId }),
  ...(e.status === undefined ? {} : { status: e.status }),
  ...(e.retryAfterMs === undefined ? {} : { retryAfterMs: e.retryAfterMs }),
});
export function createClientV2(deps: ClientDepsV2): ClientV2 {
  return createClientRuntimeV2(deps).client;
}

/** Internal runtime shared by the explicit engine and the client-scoped facade. */
export function createClientRuntimeV2(deps: ClientDepsV2) {
  const { env: explicitEnv, credentials: overrides, ...config } = deps;
  deps = {
    ...config,
    ...(config.hookIds === undefined ? {} : { hookIds: structuredClone(config.hookIds) }),
  };
  if (deps.mode !== undefined && !["dev", "prod"].includes(deps.mode))
    throw new UrimError("lock_violation", "invalid V2 mode");
  const credentials = new Map(
    Object.entries(overrides ?? {}).map(([provider, value]) => [
      provider,
      typeof value === "string" ? value : "",
    ]),
  );
  const adapters = [...deps.adapters],
    now = deps.now ?? Date.now,
    fetchFn = deps.fetch ?? globalThis.fetch;
  const environment = explicitEnv ?? globalThis.process?.env;
  const defaultCredentials = new Map<AdapterV2, string>();
  for (const adapter of adapters) {
    const name = adapter.credentialEnv;
    if (name === undefined || (adapter.provider !== "*" && credentials.has(adapter.provider)))
      continue;
    const alternate = adapter.fallbackCredentialEnv;
    const value =
      environment?.[name] || (alternate === undefined ? undefined : environment?.[alternate]);
    defaultCredentials.set(adapter, typeof value === "string" ? value : "");
  }
  if (
    deps.deadlineMs !== undefined &&
    !(
      typeof deps.deadlineMs === "number" &&
      Number.isFinite(deps.deadlineMs) &&
      deps.deadlineMs > 0
    )
  )
    throw new UrimError("invalid_definition", "deadlineMs must be finite and positive");
  const bindings = (): RuntimeBindingsV2 => ({
    adapters: adapters.map((a) => ({
      provider: a.provider,
      ...(a.revision === undefined ? {} : { revision: a.revision }),
    })),
    ...(deps.hookIds === undefined ? {} : { hookIds: deps.hookIds }),
    hooks: [
      ...(deps.onSettled === undefined ? [] : ["onSettled" as const]),
      ...(deps.onHookError === undefined ? [] : ["onHookError" as const]),
      ...(deps.now === undefined ? [] : ["clock" as const]),
      ...(deps.fetch === undefined ? [] : ["transport" as const]),
    ],
    ...(deps.deadlineMs === undefined ? {} : { deadlineMs: deps.deadlineMs }),
  });
  const registrations = (deps.registrations ?? []).map((r) => {
    const parsed = parseExecutionLock(r.lock);
    if (!parsed.ok) throw new UrimError("lock_violation", "invalid registered V2 lock");
    validateExecutionLock(parsed.lock, emitV2(r.definition, r.policy, bindings()));
    return { definition: r.definition, lock: parsed.lock };
  });
  if (deps.mode === "prod" && !registrations.length)
    throw new UrimError("lock_violation", "V2 prod requires registered definition/policy locks");
  const allowedDeadline = (ms: number | undefined) =>
    deps.mode !== "prod" ||
    deps.deadlineMs === undefined ||
    (ms !== undefined && ms <= deps.deadlineMs);
  const prepare = <I>(
    definition: DefinitionV2<I>,
    input: I,
    policyIn: RoutingPolicy,
    requiredNativeConfidence: readonly string[],
  ) => {
    const fail = (error: ErrorV2) => ({ ok: false as const, error });
    let captured: ReturnType<typeof captureExecutionV2<I>>;
    try {
      captured = captureExecutionV2(definition, policyIn, bindings());
      if (deps.mode === "prod") {
        const registration = registrations.find(
          (r) => r.definition === definition && r.lock.contract.hash === captured.emitted.hash,
        );
        if (!registration)
          return fail({ type: "lock_violation", message: "unregistered or changed V2 execution" });
        validateExecutionLock(registration.lock, captured.emitted);
      }
    } catch (e) {
      return fail({
        type: e instanceof UrimError ? e.type : "invalid_definition",
        message: e instanceof UrimError ? e.message : "invalid V2 definition or policy",
      });
    }
    const { def, policy, schema, emitted } = captured,
      contractHash = emitted.hash;
    let prepared: unknown;
    try {
      const p = def.input.parse(input);
      if (!p.ok) return fail({ type: "invalid_input", message: "input schema rejected the value" });
      prepared = def.prepare === undefined ? p.value : def.prepare(p.value);
    } catch {
      return fail({ type: "invalid_input", message: "input schema or preparation failed" });
    }
    const identity: SchemaAdapter<unknown> = {
      parse: (value) => ({ ok: true, value }),
      toJSONSchema: () => schema,
    };
    const preparedDef = defineDecisionV2({
      contract: def.contract,
      tiers: def.tiers,
      questions: def.questions,
      input: identity,
      ...(def.imageField === undefined ? {} : { imageField: def.imageField }),
    });
    const compiled = def.tiers.map((t) => {
      const target = policy.targets.find((x) => x.tierId === t.id)!;
      if (
        requiredNativeConfidence.length > 0 &&
        target.capability?.nativeChoiceConfidence !== true
      ) {
        return {
          ok: false as const,
          compiled: null,
          error: {
            type: "invalid_definition" as const,
            tier: t.id,
            message: `scoped target does not declare native confidence for ${requiredNativeConfidence.join(", ")}`,
          },
        };
      }
      const { tierId: _id, quality: _quality, ...options } = target;
      return compileRequestV2(preparedDef, t.id, prepared, {
        ...options,
        acceptance: policy.acceptance ?? "strict",
        captureRaw: policy.captureRaw ?? false,
      });
    });
    for (const c of compiled)
      if (!c.ok && (c.error.type !== "invalid_definition" || !policy.skipUnsupported))
        return fail(c.error);
    return {
      ok: true as const,
      def,
      policy,
      contractHash,
      compiled,
      emitted,
      requiredNativeConfidence,
    };
  };
  const adapterFor = (provider: string) =>
    adapters.find((a) => a.provider === provider) ?? adapters.find((a) => a.provider === "*");
  const routeChoice = (
    p: Extract<ReturnType<typeof prepare>, { ok: true }>,
    context: DecideOptionsV2["routingContext"],
  ) => {
    if (p.policy.selection === undefined) return undefined;
    const route = chooseRoute(
      p.policy.selection,
      context ?? {},
      (tierId) => {
        const index = p.def.tiers.findIndex((t) => t.id === tierId);
        return (
          p.compiled[index]?.ok === true &&
          typeof adapterFor(p.def.tiers[index]!.provider)?.sendCompiled === "function"
        );
      },
      p.policy.skipUnsupported ?? false,
    );
    if (!p.requiredNativeConfidence.length || route.trace.skipped.length === 0) return route;
    const skipped = route.trace.skipped.map((skip) => {
      const c = p.compiled[p.def.tiers.findIndex((tier) => tier.id === skip.tierId)];
      return c !== undefined && !c.ok ? { ...skip, message: c.error.message } : skip;
    });
    const detail = skipped[0]?.message;
    return {
      ...route,
      trace: { ...route.trace, skipped },
      ...(route.error?.type === "invalid_definition" && detail !== undefined
        ? { error: { ...route.error, message: detail } }
        : {}),
    };
  };
  type Prepared = Extract<ReturnType<typeof prepare>, { ok: true }>;

  const initialExposure: ExposureStateV2 = { reserved: "0", unknown: 0 };
  const exposureAfter = (step: PlanStep, previous: ExposureStateV2): ExposureStateV2 =>
    step.cost === undefined
      ? previous
      : { reserved: step.cost.reservedAfter, unknown: step.cost.unknownAfter };

  function planStep(
    p: Prepared,
    index: number,
    state: ExposureStateV2,
    budgetFallback: boolean,
  ): PlanStep {
    const tier = p.def.tiers[index]!,
      compiled = p.compiled[index]!;
    const target = p.policy.targets.find((t) => t.tierId === tier.id)!;
    const base = { tier: tier.id, timeoutMs: target.timeoutMs ?? null };
    if (!compiled.ok)
      return {
        ...base,
        action: "skip_unsupported",
        ...(p.requiredNativeConfidence.length ? { error: compiled.error } : {}),
      };
    const policy = p.policy.cost;
    if (policy === undefined) return { ...base, action: "call" };
    const quote = estimateCostV2(compiled.compiled, policy);
    const admitted = admitCostV2(policy, quote, state);
    return {
      ...base,
      action: admitted ? "call" : budgetFallback ? "skip_budget" : "stop_budget",
      cost: costTraceV2(policy, quote, state, admitted),
    };
  }

  function staticPlan(p: Prepared): PlanStep[] {
    const steps: PlanStep[] = [];
    let state = initialExposure;
    const budgetFallback = p.policy.on?.includes("budget") ?? false;
    for (let index = 0; index < p.def.tiers.length; index++) {
      const step = planStep(p, index, state, budgetFallback);
      steps.push(step);
      state = exposureAfter(step, state);
      if (step.action === "stop_budget") break;
    }
    return steps;
  }

  function contextualPlan(p: Prepared, selection: RoutingSelection, primary: string): PlanStep[] {
    const indices = new Map(p.def.tiers.map((tier, index) => [tier.id, index]));
    const budgetTarget = selection.onFailure.find((edge) => edge.reason === "budget")?.tierId;
    function path(tierId: string, state: ExposureStateV2, seen: ReadonlySet<string>): PlanStep[] {
      const index = indices.get(tierId)!;
      const visited = new Set(seen).add(tierId);
      const nextBudget =
        budgetTarget !== undefined && !visited.has(budgetTarget) ? budgetTarget : undefined;
      const tier = p.def.tiers[index]!;
      let step = planStep(p, index, state, nextBudget !== undefined);
      if (typeof adapterFor(tier.provider)?.sendCompiled !== "function")
        step = {
          tier: tierId,
          timeoutMs: step.timeoutMs,
          action: "skip_unsupported",
        };
      if (step.action === "skip_budget" && nextBudget !== undefined)
        return [step, ...path(nextBudget, state, visited)];
      if (step.action !== "call") return [step];
      // Each failure reason starts from the same reservation and visited set.
      const after = exposureAfter(step, state);
      const onFailure = selection.onFailure
        .filter((edge) => !visited.has(edge.tierId))
        .map((edge) => ({
          reason: edge.reason,
          steps: path(edge.tierId, after, visited),
        }));
      return [onFailure.length === 0 ? step : { ...step, onFailure }];
    }
    return path(primary, initialExposure, new Set());
  }

  const core = async <I>(
    definition: DefinitionV2<I>,
    input: I,
    policyIn: RoutingPolicy,
    opts: DecideOptionsV2 = {},
    requiredNativeConfidence: readonly string[] = [],
    observe?: ObserveDecision,
  ): Promise<DecisionResult> => {
    const deadlineMs =
      opts.deadlineMs === undefined ? deps.deadlineMs : (opts.deadlineMs ?? undefined);
    const attempts: AttemptV2[] = [],
      requestIds: Record<string, string> = {};
    function recordAttempt(attempt: AttemptV2, index: number, skipped = false): void {
      attempts.push(attempt);
      observe?.(skipped ? "urim.skip" : "urim.attempt", {
        "urim.tier.index": index,
        "urim.attempt.outcome":
          skipped || attempt.error === undefined
            ? attempt.outcome
            : telemetryErrorCode(attempt.error.type),
        "urim.attempt.adapter_entered": attempt.timing?.dispatchStarted ?? false,
      });
    }
    let routing: RoutingTraceV2 | undefined;
    const finish = (result: DecisionResult): DecisionResult =>
      routing === undefined ? result : deepFreeze({ ...result, routing });
    const fail = (error: ErrorV2): DecisionResult =>
      finish(
        deepFreeze({
          ok: false,
          envelope: null,
          error,
          attempts: [...attempts],
        }),
      );
    const cancelled = () => opts.signal?.aborted === true;
    if (cancelled()) return fail({ type: "cancelled", message: "aborted" });
    const started = now(),
      at = new Date(started).toISOString();
    if (
      deadlineMs !== undefined &&
      !(typeof deadlineMs === "number" && Number.isFinite(deadlineMs) && deadlineMs > 0)
    )
      return fail({ type: "invalid_input", message: "deadlineMs must be finite and positive" });
    if (!allowedDeadline(deadlineMs))
      return fail({
        type: "lock_violation",
        message: "per-call deadline cannot widen the pinned default",
      });
    const preparation = prepare(definition, input, policyIn, requiredNativeConfidence);
    if (!preparation.ok) return fail(preparation.error);
    const { def, policy, contractHash, compiled, emitted } = preparation;
    const route = routeChoice(preparation, opts.routingContext);
    routing = route?.trace;
    const tierIndex = (id: string) => def.tiers.findIndex((tier) => tier.id === id);
    if (observe !== undefined && routing !== undefined) {
      for (const skip of routing.skipped) {
        const index = tierIndex(skip.tierId);
        observe("urim.skip", {
          ...(index < 0 ? {} : { "urim.tier.index": index }),
          "urim.attempt.outcome": "skipped_unsupported",
          "urim.attempt.adapter_entered": false,
        });
      }
    }
    if (route?.error !== undefined) return fail(route.error);
    const seen = new Set<number>();
    const fallback = (reason: ErrorV2["type"] | undefined): string | undefined =>
      policy.selection?.onFailure.find((step) => step.reason === reason)?.tierId;
    const continues = (reason: ErrorV2["type"]) =>
      policy.selection === undefined
        ? isFailureReason(reason) && policy.on?.includes(reason) === true
        : fallback(reason) !== undefined;
    const pins = () => deps.mode !== "prod" || pinsCurrentV2(def, emitted, bindings().adapters);
    let exposure: ExposureStateV2 = { reserved: "0", unknown: 0 };
    let spent = false,
      last: DecisionResult | undefined,
      rejected: (() => DecisionResult) | undefined;
    const initial = routing?.primaryTierId == null ? 0 : tierIndex(routing.primaryTierId);
    // The envelope marks the first tier as primary. Frame it with the selected primary and keep the original lock hash.
    const resultDefinition =
      initial === 0
        ? def
        : {
            ...def,
            tiers: [def.tiers[initial]!, ...def.tiers.filter((_, index) => index !== initial)],
          };
    const advance = (index: number): number => {
      if (policy.selection === undefined) return index + 1;
      const target = fallback(last?.error?.type);
      return target === undefined ? -1 : tierIndex(target);
    };
    let nextFallback: { from: number; reason: ErrorV2["type"] } | undefined;
    for (let i = initial; i >= 0 && i < def.tiers.length && !seen.has(i); i = advance(i)) {
      const tier = def.tiers[i]!;
      seen.add(i);
      if (cancelled()) return fail({ type: "cancelled", message: "aborted" });
      if (!pins()) return fail({ type: "lock_violation", message: "execution pins changed" });
      if (observe !== undefined && nextFallback !== undefined) {
        observe("urim.fallback", {
          "urim.fallback.from_index": nextFallback.from,
          "urim.fallback.to_index": i,
          "urim.fallback.reason": telemetryErrorCode(nextFallback.reason),
        });
        nextFallback = undefined;
      }
      const c = compiled[i]!;
      if (!c.ok) {
        recordAttempt(
          {
            tier: tier.id,
            outcome: "skipped_unsupported",
            latencyMs: 0,
            error: c.error,
          },
          i,
          true,
        );
        continue;
      }
      const adapter = adapterFor(tier.provider);
      if (!adapter || typeof adapter.sendCompiled !== "function")
        return fail({
          type: "invalid_definition",
          message: "no compiled-send adapter for tier",
          tier: tier.id,
        });
      const target = policy.targets.find((t) => t.tierId === tier.id)!;
      const before = exposure,
        quote = policy.cost === undefined ? undefined : estimateCostV2(c.compiled, policy.cost);
      const t0 = now();
      let remaining =
        deadlineMs === undefined ? undefined : spent ? 0 : Math.max(0, deadlineMs - (t0 - started));
      const allocation = target.timeoutMs;
      let allocationBinds =
        allocation !== undefined && (remaining === undefined || allocation < remaining);
      let effective = allocationBinds ? allocation : remaining;
      let dispatchStarted = false,
        blockedByTotal = false;
      if (cancelled()) return fail({ type: "cancelled", message: "aborted" });
      if (
        remaining !== 0 &&
        policy.cost !== undefined &&
        quote !== undefined &&
        !admitCostV2(policy.cost, quote, before)
      ) {
        const error: ErrorV2 = {
          type: "budget",
          message: "known estimated exposure exceeds configured cap",
          tier: tier.id,
        };
        recordAttempt(
          {
            tier: tier.id,
            outcome: "skipped_budget",
            latencyMs: 0,
            error,
            capability: c.compiled.capability,
            cost: costTraceV2(policy.cost, quote, before, false),
            timing: {
              allocationMs: allocation ?? null,
              totalRemainingMs: remaining ?? null,
              effectiveTimeoutMs: effective ?? null,
              timeoutScope: null,
              dispatchStarted: false,
            },
          },
          i,
          true,
        );
        last = fail(error);
        if (!continues("budget")) return last;
        if (observe !== undefined) nextFallback = { from: i, reason: "budget" };
        continue;
      }
      const credentialOverride = credentials.has(tier.provider);
      const credential = credentials.get(tier.provider) ?? defaultCredentials.get(adapter) ?? "";
      let sent = await sendOnce(
        {
          provider: adapter.provider,
          send: (_req, io) => {
            if (io.signal.aborted) throw new UrimError("cancelled", "aborted");
            if (deadlineMs !== undefined && now() - started >= deadlineMs) {
              blockedByTotal = true;
              remaining = 0;
              effective = 0;
              allocationBinds = false;
              throw new UrimError("timeout", "total deadline exhausted before adapter entry", {
                tier: tier.id,
              });
            }
            if (!pins())
              throw new UrimError("lock_violation", "execution pins changed before adapter entry");
            dispatchStarted = true;
            if (policy.cost !== undefined && quote !== undefined) {
              const cost = costTraceV2(policy.cost, quote, before, true);
              exposure = { reserved: cost.reservedAfter, unknown: cost.unknownAfter };
            }
            return adapter.sendCompiled(
              c.compiled,
              credentialOverride ? { ...io, credentialOverride } : io,
            );
          },
        },
        tier,
        c.compiled.wire,
        credential,
        fetchFn,
        opts.signal,
        effective,
      );
      const timerFired = blockedByTotal || (!sent.ok && sent.deadlineSpent === true);
      if (timerFired && !allocationBinds) spent = true;
      if (cancelled()) {
        const requestId = sent.ok ? requestIdOf(tier, sent.reply) : sent.error.requestId;
        sent = {
          ok: false,
          error: new UrimError("cancelled", "aborted", {
            tier: tier.id,
            ...(requestId === undefined ? {} : { requestId }),
          }),
        };
      }
      const latencyMs = Math.max(0, now() - t0);
      if (!cancelled() && !pins())
        sent = {
          ok: false,
          error: new UrimError("lock_violation", "execution pins changed during send", {
            tier: tier.id,
          }),
        };
      const unavailableSentinel =
        Object.hasOwn(DESCRIPTORS, tier.provider) &&
        DESCRIPTORS[tier.provider]?.confidenceUnavailableSentinel === true;
      const geminiDecisions = isGeminiDecisionsScope(
        tier.provider,
        c.compiled.request.model,
        c.compiled.wire.url,
        c.compiled.apiVersion,
      );
      const cloudflareClefRest = isCloudflareClefScope(
        tier.provider,
        c.compiled.request.model,
        c.compiled.wire.url,
        c.compiled.apiVersion,
      );
      const microsoftDecisions = isMicrosoftDecisionsScope(
        tier.provider,
        c.compiled.wire.url,
        c.compiled.apiVersion,
      );
      const decodeOptions = {
        unavailableSentinel,
        geminiDecisions,
        cloudflareClefRest,
        microsoftDecisions,
      };
      let decoded = sent.ok
        ? decodeReplyV2(c.compiled.request, tier, sent.reply, decodeOptions)
        : null;
      if (decoded?.ok && requiredNativeConfidence.length > 0) {
        const outcomes = decoded.projection.outcomes;
        const missing = requiredNativeConfidence.find(
          (questionId) =>
            !outcomes.some(
              (outcome) =>
                outcome.id === questionId &&
                outcome.status === "answered" &&
                outcome.answer.confidence.source === "native" &&
                outcome.answer.confidence.nativeValue !== null,
            ),
        );
        if (missing !== undefined) {
          decoded = {
            ...decoded,
            ok: false,
            projection: null,
            error: {
              type: "nonconformant_response",
              tier: tier.id,
              message: `native confidence missing for "${missing}"`,
            },
          };
        }
      }
      const quality =
        decoded?.projection === null || decoded === null
          ? null
          : evaluateQualityV2(
              decoded.projection.outcomes,
              policy.targets.find((t) => t.tierId === tier.id)!.quality ?? [],
            );
      if (quality && sent.ok)
        decoded = decodeReplyV2(c.compiled.request, tier, sent.reply, {
          ...decodeOptions,
          policyRejectedIds: quality.rejectedIds,
        });
      const error =
        decoded === null
          ? sent.ok
            ? null
            : asData(sent.error)
          : decoded.ok
            ? null
            : decoded.error;
      const rid = decoded?.requestId ?? (sent.ok ? undefined : sent.error.requestId);
      if (rid !== undefined && rid !== null) requestIds[tier.id] = rid;
      recordAttempt(
        {
          tier: tier.id,
          outcome: error?.type ?? "ok",
          latencyMs,
          capability: c.compiled.capability,
          timing: {
            allocationMs: allocation ?? null,
            totalRemainingMs: remaining ?? null,
            effectiveTimeoutMs: effective ?? null,
            timeoutScope:
              error?.type === "timeout"
                ? timerFired
                  ? allocationBinds
                    ? "attempt"
                    : "total"
                  : "transport"
                : null,
            dispatchStarted,
          },
          ...(policy.cost === undefined || quote === undefined
            ? {}
            : { cost: costTraceV2(policy.cost, quote, before, dispatchStarted) }),
          ...(error === null ? {} : { error }),
          ...(quality === null ? {} : { assessments: quality.assessments }),
          ...(decoded?.projection == null ? {} : { projection: decoded.projection }),
        },
        i,
      );
      if (decoded?.projection != null) {
        const snapshot = decoded;
        rejected = () =>
          finish(
            buildResultV2({
              def: resultDefinition,
              contractHash,
              tier,
              decoded: snapshot,
              cuts: {},
              attempts,
              requestIds,
              at,
            }),
          );
        last = rejected();
      } else last = fail(error!);
      if (last.ok) return last;
      if (error === null || !isFailureReason(error.type) || !continues(error.type)) return last;
      if (observe !== undefined) nextFallback = { from: i, reason: error.type };
    }
    if (last && !last.ok && last.error.type === "budget") return last;
    return last && !last.ok && last.error.type === "acceptance_failed"
      ? rejected!()
      : fail({
          type: last === undefined ? "invalid_definition" : "all_tiers_failed",
          message: last === undefined ? "no compatible tier" : "configured tiers exhausted",
        });
  };
  const pending = new Set<Promise<void>>();
  let warned = false;
  const settle = (result: DecisionResult): DecisionResult => {
    const record = deepFreeze({ settled: "urim/2" as const, result });
    if (deps.onSettled !== undefined) {
      const hook = deps.onSettled;
      const p: Promise<void> = Promise.resolve()
        .then(() => hook(record))
        .catch((error: unknown) => {
          try {
            if (deps.onHookError) deps.onHookError(error, record);
            else if (!warned) {
              warned = true;
              console.warn("urim: V2 onSettled failed");
            }
          } catch {
            /* isolate the error sink */
          }
        })
        .finally(() => pending.delete(p));
      pending.add(p);
    }
    return result;
  };
  const decideAndSettle = async <I>(
    def: DefinitionV2<I>,
    input: I,
    policy: RoutingPolicy,
    opts?: DecideOptionsV2,
    requiredNativeConfidence?: readonly string[],
    observe?: ObserveDecision,
  ): Promise<DecisionResult> =>
    settle(await core(def, input, policy, opts, requiredNativeConfidence, observe));

  const client = {
    emit: (def, policy) => emitV2(def, policy, bindings()),
    explain<I>(
      definition: DefinitionV2<I>,
      input: I,
      policyIn: RoutingPolicy,
      opts: Pick<DecideOptionsV2, "deadlineMs" | "routingContext"> = {},
      requiredNativeConfidence: readonly string[] = [],
    ): ExecutionPlan {
      const deadlineMs =
        opts.deadlineMs === undefined ? deps.deadlineMs : (opts.deadlineMs ?? undefined);
      if (
        deadlineMs !== undefined &&
        !(typeof deadlineMs === "number" && Number.isFinite(deadlineMs) && deadlineMs > 0)
      )
        return {
          ok: false,
          error: { type: "invalid_input", message: "deadlineMs must be finite and positive" },
        };
      if (!allowedDeadline(deadlineMs))
        return {
          ok: false,
          error: {
            type: "lock_violation",
            message: "per-call deadline cannot widen the pinned default",
          },
        };
      const p = prepare(definition, input, policyIn, requiredNativeConfidence);
      if (!p.ok) return p;
      const route = routeChoice(p, opts.routingContext);
      if (route?.error !== undefined)
        return {
          ok: false,
          error: route.error,
          routing: route.trace,
        };
      const selection = p.policy.selection,
        primary = route?.trace.primaryTierId;
      const contextual = selection !== undefined && primary != null;
      const steps = contextual ? contextualPlan(p, selection, primary) : staticPlan(p);
      const assumption = contextual
        ? "conditional_on_attempt_failure"
        : "all_reached_attempts_fall_back";
      return deepFreeze({
        ok: true,
        contract: p.def.contract,
        deadlineMs: deadlineMs ?? null,
        assumption,
        steps,
        ...(route === undefined ? {} : { routing: route.trace }),
      });
    },
    decide(def, input, policy, opts) {
      return decideAndSettle(def, input, policy, opts);
    },
    async flush() {
      while (pending.size) await Promise.allSettled([...pending]);
    },
  } satisfies ClientV2;
  return {
    client,
    decide: decideAndSettle,
    settle,
  };
}
