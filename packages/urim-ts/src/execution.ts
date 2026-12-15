import {
  captureExecution,
  emitExecution,
  validateExecutionLock,
  parseExecutionLock,
  pinsCurrent,
  type HookIds,
  type RuntimeBindings,
  type ExecutionLock,
  type EmittedExecution,
} from "./execution-lock.ts";
import { chooseRoute, type RoutingSelection } from "./routing.ts";
import type { RoutingPolicy } from "./routing-policy.ts";
export type { RoutingTarget } from "./routing.ts";
/** Policy-based execution with opt-in registered production identity. */
import type { ResolvedDefinition } from "./decision-definition.ts";
import { compileCapturedRequest } from "./request.ts";
import { buildDecisionResult, decodeDecisionReply } from "./response.ts";
import { evaluateQuality } from "./quality.ts";
import { isFailureReason, UrimError } from "./errors.ts";
import { requestIdOf } from "./camps/index.ts";
import {
  DESCRIPTORS,
  inactiveModelReason,
  isCloudflareClefScope,
  isGeminiDecisionsScope,
  isMicrosoftDecisionsScope,
} from "./descriptors.ts";
import { isRecordedTransport } from "./recorded-transport.ts";
import { sendOnce } from "./client.ts";
import type { Adapter } from "./testing.ts";
import { telemetryErrorCode, type ObserveDecision } from "./decision-observer.ts";
import type { WireReply } from "./types.ts";
import type {
  DecisionAttempt,
  CompiledRequest,
  DecisionError,
  DecisionResult,
  ExecutionPlan,
  JsonValue,
  RoutingTrace,
  PlanStep,
} from "./decision-types.ts";
import { deepFreeze } from "./freeze.ts";
import { estimateDecisionCost, admitCost, costTrace, type ExposureState } from "./cost.ts";
export type DecisionAdapter = Pick<Adapter, "provider" | "credentialEnv"> & {
  readonly revision?: string;
  readonly fallbackCredentialEnv?: string;
  sendCompiled(
    compiled: CompiledRequest,
    io: Parameters<Adapter["send"]>[1] & {
      readonly credentialOverride?: boolean;
    },
  ): Promise<WireReply>;
};
export type SettledDecision = {
  readonly settled: "urim/2";
  readonly result: DecisionResult;
};
export type PolicyBoundRegistration = {
  readonly definition: ResolvedDefinition<any>;
  readonly policy: RoutingPolicy;
  readonly lock: ExecutionLock;
};
export type PolicyClientOptions = {
  readonly hookIds?: HookIds;
  readonly registrations?: readonly PolicyBoundRegistration[];
  readonly adapters: readonly DecisionAdapter[];
  readonly credentials?: Readonly<Record<string, string>>;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly mode?: "dev" | "prod";
  readonly now?: () => number;
  readonly fetch?: typeof fetch;
  readonly deadlineMs?: number;
  readonly onSettled?: (settled: SettledDecision) => void | Promise<void>;
  readonly onHookError?: (error: unknown, settled: SettledDecision) => void;
};
export type OrderedDecideOptions = {
  readonly signal?: AbortSignal;
  readonly deadlineMs?: number | null;
  readonly routingContext?: Readonly<Record<string, JsonValue>>;
};
export type PolicyClient = {
  emit<I>(def: ResolvedDefinition<I>, policy: RoutingPolicy): EmittedExecution;
  flush(): Promise<void>;
  explain<I>(
    def: ResolvedDefinition<I>,
    input: I,
    policy: RoutingPolicy,
    opts?: Pick<OrderedDecideOptions, "deadlineMs" | "routingContext">,
  ): ExecutionPlan;
  decide<I>(
    def: ResolvedDefinition<I>,
    input: I,
    policy: RoutingPolicy,
    opts?: OrderedDecideOptions,
  ): Promise<DecisionResult>;
};
const asData = (e: UrimError): DecisionError => ({
  type: e.type,
  message: e.message,
  ...(e.tier === undefined ? {} : { tier: e.tier }),
  ...(e.requestId === undefined ? {} : { requestId: e.requestId }),
  ...(e.status === undefined ? {} : { status: e.status }),
  ...(e.retryAfterMs === undefined ? {} : { retryAfterMs: e.retryAfterMs }),
});
export function createPolicyClient(deps: PolicyClientOptions): PolicyClient {
  return createPolicyRuntime(deps).client;
}

/** Internal runtime shared by the explicit engine and the client-scoped facade. */
export function createPolicyRuntime(deps: PolicyClientOptions) {
  const { env: explicitEnv, credentials: overrides, ...config } = deps;
  deps = {
    ...config,
    ...(config.hookIds === undefined ? {} : { hookIds: structuredClone(config.hookIds) }),
  };
  if (deps.mode !== undefined && !["dev", "prod"].includes(deps.mode))
    throw new UrimError("lock_violation", "invalid client mode");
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
  const defaultCredentials = new Map<DecisionAdapter, string>();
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
  const bindings = (): RuntimeBindings => ({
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
    if (!parsed.ok) throw new UrimError("lock_violation", "invalid registered execution lock");
    validateExecutionLock(parsed.lock, emitExecution(r.definition, r.policy, bindings()));
    return { definition: r.definition, lock: parsed.lock };
  });
  if (deps.mode === "prod" && !registrations.length)
    throw new UrimError("lock_violation", "production requires registered definition/policy locks");
  const allowedDeadline = (ms: number | undefined) =>
    deps.mode !== "prod" ||
    deps.deadlineMs === undefined ||
    (ms !== undefined && ms <= deps.deadlineMs);
  const prepare = <I>(
    definition: ResolvedDefinition<I>,
    input: I,
    policyIn: RoutingPolicy,
    requiredNativeConfidence: readonly string[],
  ) => {
    const fail = (error: DecisionError) => ({ ok: false as const, error });
    let captured: ReturnType<typeof captureExecution<I>>;
    try {
      captured = captureExecution(definition, policyIn, bindings());
      if (deps.mode === "prod") {
        const registration = registrations.find(
          (r) => r.definition === definition && r.lock.contract.hash === captured.emitted.hash,
        );
        if (!registration)
          return fail({ type: "lock_violation", message: "unregistered or changed execution" });
        validateExecutionLock(registration.lock, captured.emitted);
      }
    } catch (e) {
      return fail({
        type: e instanceof UrimError ? e.type : "invalid_definition",
        message: e instanceof UrimError ? e.message : "invalid definition or policy",
      });
    }
    const { def, policy, emitted } = captured,
      contractHash = emitted.hash;
    if (!isRecordedTransport(fetchFn)) {
      for (const tier of def.tiers) {
        const message = inactiveModelReason(tier.provider, tier.model);
        if (message) {
          return fail({
            type: "invalid_definition",
            message,
            tier: tier.id,
          });
        }
      }
    }
    let prepared: unknown;
    try {
      const p = def.input.parse(input);
      if (!p.ok) return fail({ type: "invalid_input", message: "input schema rejected the value" });
      prepared = def.prepare === undefined ? p.value : def.prepare(p.value);
    } catch {
      return fail({ type: "invalid_input", message: "input schema or preparation failed" });
    }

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
      return compileCapturedRequest(def, t.id, prepared, {
        ...options,
        acceptance: policy.acceptance ?? "strict",
        captureRaw: policy.captureRaw ?? false,
      }, "prepared");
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
  function adapterFor(provider: string) {
    const adapter = adapters.find(a => a.provider === provider) ?? adapters.find(a => a.provider === "*");
    return typeof adapter?.sendCompiled === "function" ? adapter : undefined;
  }

  const missingAdapter = (tier: string): DecisionError => ({
    type: "invalid_definition",
    message: "no compiled-send adapter for tier",
    tier,
  });

  const routeChoice = (
    p: Extract<ReturnType<typeof prepare>, { ok: true }>,
    context: OrderedDecideOptions["routingContext"],
  ) => {
    if (p.policy.selection === undefined) return undefined;
    const route = chooseRoute(
      p.policy.selection,
      context ?? {},
      (tierId) => {
        const index = p.def.tiers.findIndex((t) => t.id === tierId);
        return (
          p.compiled[index]?.ok === true &&
          adapterFor(p.def.tiers[index]!.provider) !== undefined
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

  const initialExposure: ExposureState = { reserved: "0", unknown: 0 };
  const exposureAfter = (step: PlanStep, previous: ExposureState): ExposureState =>
    step.cost === undefined
      ? previous
      : { reserved: step.cost.reservedAfter, unknown: step.cost.unknownAfter };

  function planStep(
    p: Prepared,
    index: number,
    state: ExposureState,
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
    const quote = estimateDecisionCost(compiled.compiled, policy);
    const admitted = admitCost(policy, quote, state);
    return {
      ...base,
      action: admitted ? "call" : budgetFallback ? "skip_budget" : "stop_budget",
      cost: costTrace(policy, quote, state, admitted),
    };
  }

  function staticPlan(p: Prepared): PlanStep[] | DecisionError {
    const steps: PlanStep[] = [];
    let state = initialExposure;
    const budgetFallback = p.policy.on?.includes("budget") ?? false;
    for (let index = 0; index < p.def.tiers.length; index++) {
      const tier = p.def.tiers[index]!;
      if (p.compiled[index]!.ok && !adapterFor(tier.provider)) return missingAdapter(tier.id);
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
    function path(tierId: string, state: ExposureState, seen: ReadonlySet<string>): PlanStep[] {
      const index = indices.get(tierId)!;
      const visited = new Set(seen).add(tierId);
      const nextBudget =
        budgetTarget !== undefined && !visited.has(budgetTarget) ? budgetTarget : undefined;
      const tier = p.def.tiers[index]!;
      let step = planStep(p, index, state, nextBudget !== undefined);
      if (!adapterFor(tier.provider))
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
    definition: ResolvedDefinition<I>,
    input: I,
    policyIn: RoutingPolicy,
    opts: OrderedDecideOptions = {},
    requiredNativeConfidence: readonly string[] = [],
    observe?: ObserveDecision,
  ): Promise<DecisionResult> => {
    const deadlineMs =
      opts.deadlineMs === undefined ? deps.deadlineMs : (opts.deadlineMs ?? undefined);
    const attempts: DecisionAttempt[] = [],
      requestIds: Record<string, string> = {};
    function recordAttempt(attempt: DecisionAttempt, index: number, skipped = false): void {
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
    let routing: RoutingTrace | undefined;
    const finish = (result: DecisionResult): DecisionResult =>
      routing === undefined ? result : deepFreeze({ ...result, routing });
    const fail = (error: DecisionError): DecisionResult =>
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
    const fallback = (reason: DecisionError["type"] | undefined): string | undefined =>
      policy.selection?.onFailure.find((step) => step.reason === reason)?.tierId;
    const continues = (reason: DecisionError["type"]) =>
      policy.selection === undefined
        ? isFailureReason(reason) && policy.on?.includes(reason) === true
        : fallback(reason) !== undefined;
    const pins = () => deps.mode !== "prod" || pinsCurrent(def, emitted, bindings().adapters);
    let exposure: ExposureState = { reserved: "0", unknown: 0 };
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
    let nextFallback: { from: number; reason: DecisionError["type"] } | undefined;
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
      if (!adapter) return fail(missingAdapter(tier.id));
      const target = policy.targets.find((t) => t.tierId === tier.id)!;
      const before = exposure,
        quote = policy.cost === undefined ? undefined : estimateDecisionCost(c.compiled, policy.cost);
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
        !admitCost(policy.cost, quote, before)
      ) {
        const error: DecisionError = {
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
            cost: costTrace(policy.cost, quote, before, false),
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
              const cost = costTrace(policy.cost, quote, before, true);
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
        ? decodeDecisionReply(c.compiled.request, tier, sent.reply, decodeOptions)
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
          : evaluateQuality(
              decoded.projection.outcomes,
              policy.targets.find((t) => t.tierId === tier.id)!.quality ?? [],
            );
      if (quality && sent.ok)
        decoded = decodeDecisionReply(c.compiled.request, tier, sent.reply, {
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
            : { cost: costTrace(policy.cost, quote, before, dispatchStarted) }),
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
            buildDecisionResult({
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
              console.warn("urim: onSettled failed");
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
    def: ResolvedDefinition<I>,
    input: I,
    policy: RoutingPolicy,
    opts?: OrderedDecideOptions,
    requiredNativeConfidence?: readonly string[],
    observe?: ObserveDecision,
  ): Promise<DecisionResult> =>
    settle(await core(def, input, policy, opts, requiredNativeConfidence, observe));

  const client = {
    emit: (def, policy) => emitExecution(def, policy, bindings()),
    explain<I>(
      definition: ResolvedDefinition<I>,
      input: I,
      policyIn: RoutingPolicy,
      opts: Pick<OrderedDecideOptions, "deadlineMs" | "routingContext"> = {},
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
      if (!Array.isArray(steps)) return { ok: false, error: steps };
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
  } satisfies PolicyClient;
  return {
    client,
    decide: decideAndSettle,
    settle,
  };
}
