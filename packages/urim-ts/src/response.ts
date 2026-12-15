import { checkDecisionRequest } from "./request-validation.ts";
/** Pure opt-in response boundary. It does not compile requests, perform I/O or apply locks/routing. */
import type { Definition, Tier, WireReply } from "./types.ts";
import type {
  DecisionRequest,
  PortableAnswer,
  DecisionConfidence,
  Distribution,
  QuestionOutcome,
  DecisionProjection,
  DecodedReply,
  DecisionError,
  DecisionResult,
  DecisionAttempt,
  DecisionFallback,
} from "./decision-types.ts";
import { PROBABILITY_TOLERANCE, validateNativeQuestions } from "./camps/validation.ts";
import { isRecord } from "./camps/shared.ts";
import {
  CLOUDFLARE_CLEF_FLASH_MODEL,
  Provider,
  descriptorFor,
  GEMINI_DECISIONS_MODEL,
  header,
  MICROSOFT_DECISIONS_MODEL,
} from "./descriptors.ts";
import { requestIdOf } from "./camps/index.ts";
import { classifyVendorReply } from "./classify.ts";
import { buildEnvelope, type EnvelopeParts } from "./envelope.ts";
import { deepFreeze } from "./freeze.ts";
import { binaryMargin, isCount, isJsonValue } from "./validation.ts";
import { projectionIssues, readDecisionEnvelope } from "./envelope-reader.ts";

export type DecisionDecodeOptions = {
  readonly unavailableSentinel?: boolean;
  readonly policyRejectedIds?: readonly string[];
  readonly geminiDecisions?: boolean;
  readonly cloudflareClefRest?: boolean;
  readonly microsoftDecisions?: boolean;
};

const geminiHttpBlock = new Set([
  "safety",
  "prohibited_content",
  "blocklist",
  "image_safety",
  "content_blocked",
]);
const geminiFeedbackBlock = new Set(["safety", "other", "blocklist", "prohibited_content", "image_safety"]);
function geminiBlockReason(status: number, body: unknown): string | null {
  if (!isRecord(body)) return null;
  const feedback = body["prompt_feedback"],
    error = body["error"];
  const reason = isRecord(feedback) ? feedback["block_reason"] : null;
  if (typeof reason === "string" && reason.trim())
    return geminiFeedbackBlock.has(reason) ? reason : "unspecified";
  const code = isRecord(error) ? error["code"] : null;
  return status === 400 && typeof code === "string" && geminiHttpBlock.has(code) ? code : null;
}

// Workers AI error codes: https://developers.cloudflare.com/workers-ai/platform/errors/
function cloudflareApplicationError(body: Record<string, unknown>): DecisionError["type"] {
  const errors = body.errors;
  if (
    !Array.isArray(errors) ||
    errors.length === 0 ||
    errors.some((error) => !isRecord(error) || !isCount(error.code))
  )
    return "nonconformant_response";
  const codes = errors.map((error) => error.code);
  if (codes.some((code) => [3023, 3041, 5016, 5018, 5035].includes(code))) return "auth";
  if (codes.every((code) => code === 3040)) return "provider_unavailable";
  if (codes.every((code) => code === 3036)) return "rate_limited";
  if (codes.every((code) => code === 3007 || code === 3008)) return "timeout";
  return "invalid_request";
}

function nativeMetadata(body: Record<string, unknown>, gemini: boolean, microsoft: boolean) {
  const model = body["model"],
    usage = body["usage"];
  if (gemini || microsoft) {
    if ((model != null && typeof model !== "string") || (usage != null && !isRecord(usage))) return null;
    const input = isRecord(usage) ? (usage[gemini ? "total_input_tokens" : "input_tokens"] ?? null) : null;
    const output = isRecord(usage) ? (usage[gemini ? "total_output_tokens" : "output_tokens"] ?? null) : null;
    return (input === null || isCount(input)) && (output === null || isCount(output))
      ? {
          model: model ?? null,
          input,
          output,
        }
      : null;
  }
  if (
    !Object.hasOwn(body, "model") ||
    !Object.hasOwn(body, "usage") ||
    typeof model !== "string" ||
    !isRecord(usage) ||
    !Object.hasOwn(usage, "input_tokens") ||
    !Object.hasOwn(usage, "output_tokens") ||
    !isCount(usage["input_tokens"]) ||
    !isCount(usage["output_tokens"])
  )
    return null;
  return {
    model,
    input: usage["input_tokens"],
    output: usage["output_tokens"],
  };
}
export function decodeDecisionReply(
  request: DecisionRequest,
  tier: Tier,
  reply: WireReply,
  opts: DecisionDecodeOptions = {},
): DecodedReply {
  const scopedMicrosoft =
    opts.microsoftDecisions === true && tier.provider === "microsoft" && tier.camp === "systemone";
  const rid = (scopedMicrosoft ? header(reply.headers, "apim-request-id") : requestIdOf(tier, reply)) ?? null;
  const base = { tierId: tier.id, requestId: rid };
  const fail = (type: DecisionError["type"], message: string, extra: Partial<DecisionError> = {}): DecodedReply =>
    deepFreeze({
      ...base,
      ok: false as const,
      projection: null,
      error: {
        type,
        message,
        tier: tier.id,
        ...(rid === null ? {} : { requestId: rid }),
        ...extra,
      },
    });
  const check = checkDecisionRequest(request);
  if (check.type !== "valid")
    return fail("invalid_definition", check.message, {
      issues: [{ path: "request", message: check.message }],
    });
  if (request.family !== tier.camp) return fail("invalid_definition", "request family differs from tier");
  const rejected = opts.policyRejectedIds ?? [];
  if (
    !Array.isArray(rejected) ||
    rejected.some((id) => typeof id !== "string" || !request.questions.some((q) => q.id === id)) ||
    new Set(rejected).size !== rejected.length ||
    (opts.unavailableSentinel !== undefined && typeof opts.unavailableSentinel !== "boolean")
  )
    return fail("invalid_definition", "invalid policy rejection IDs or sentinel setting");
  if (!Number.isInteger(reply.status) || reply.status < 100 || reply.status > 599)
    return fail("nonconformant_response", "invalid HTTP status");
  const scopedGemini =
    opts.geminiDecisions === true &&
    tier.provider === "google" &&
    request.family === "systemone" &&
    request.model === GEMINI_DECISIONS_MODEL;
  const scopedClef =
    opts.cloudflareClefRest === true &&
    tier.provider === "cloudflare" &&
    request.family === "systemone" &&
    request.model === CLOUDFLARE_CLEF_FLASH_MODEL;
  const block = scopedGemini ? geminiBlockReason(reply.status, reply.body) : null;
  if (block !== null)
    return fail("refused", `Gemini Decisions blocked the request (${block})`, { status: reply.status });
  const failure = classifyVendorReply(descriptorFor(tier), reply);
  const body = reply.body;
  const validBody =
    isRecord(body) && (failure.type === null || (scopedClef && reply.status === 429)) && isJsonValue(body);
  const cfError = scopedClef && validBody && body.success === false ? cloudflareApplicationError(body) : null;
  const httpError = reply.status === 429 && cfError === "provider_unavailable" ? cfError : failure.type;
  const httpDetails = {
    status: reply.status,
    ...(failure.retryAfterMs === undefined ? {} : { retryAfterMs: failure.retryAfterMs }),
  };
  if (httpError !== null) return fail(httpError, `HTTP ${reply.status} from ${tier.id}`, httpDetails);
  if (!validBody) return fail("nonconformant_response", "native response must contain bounded acyclic JSON");
  if (cfError !== null) return fail(cfError, "Cloudflare Workers AI reported a REST error", httpDetails);
  const payload = scopedClef
    ? body.success === true && Array.isArray(body.errors) && body.errors.length === 0 && isRecord(body.result)
      ? body.result
      : null
    : body;
  if (payload === null) return fail("nonconformant_response", "invalid Cloudflare Workers AI REST envelope");
  const questions = Object.fromEntries(
    request.questions.map((q) => [
      q.id,
      {
        type: q.kind === "binary" ? "noul" : q.kind === "ordinal" ? "score" : "choice",
        prompt: q.instructions,
        options:
          q.kind === "binary"
            ? { yes: q.criteria?.yes ?? "yes", no: q.criteria?.no ?? "no" }
            : Object.fromEntries(
                (q.kind === "choice" ? q.options : q.levels).map((o) => [o.id, o.description]),
              ),
      },
    ]),
  ) as Definition["questions"];
  const order = new Map(
    request.questions.map((q) => [
      q.id,
      q.kind === "binary" ? ["yes", "no"] : (q.kind === "choice" ? q.options : q.levels).map((o) => o.id),
    ]),
  );
  const native = validateNativeQuestions(
    questions,
    payload,
    request.family,
    opts.unavailableSentinel === true,
    order,
    scopedMicrosoft,
  );
  if (!native.ok) return fail("nonconformant_response", native.message);
  const metadata = nativeMetadata(payload, scopedGemini, scopedMicrosoft);
  if (metadata === null)
    return fail("nonconformant_response", "missing or invalid native model/usage metadata");
  if (
    scopedMicrosoft &&
    metadata.model !== null &&
    metadata.model.toLowerCase() !== MICROSOFT_DECISIONS_MODEL
  ) {
    return fail("nonconformant_response", "Foundry returned a model other than Microsoft-Decision-1.1");
  }
  if (tier.provider === Provider.Fastino) {
    if (metadata.model !== "glide")
      return fail("nonconformant_response", "Fastino did not report the GLiDE engine");
    // The native validator has already checked the complete finite distribution.
    for (const answer of native.answers.values()) {
      if (answer.type !== "choice") continue;
      const probabilities = answer.probabilities as Record<string, number>;
      const selected = String(answer.choice);
      let runnerUp = 0;
      for (const [id, value] of Object.entries(probabilities)) {
        if (id !== selected) runnerUp = Math.max(runnerUp, value);
      }
      const margin = probabilities[selected]! - runnerUp;
      if (Math.abs(margin - Number(answer.confidence)) > PROBABILITY_TOLERANCE)
        return fail("nonconformant_response", "GLiDE confidence differs from its top-two probability margin");
    }
  }
  const outcomes: QuestionOutcome[] = request.questions.map((q) => {
    const a = native.answers.get(q.id)!;
    if (a["type"] === "refusal")
      return {
        id: q.id,
        status: "refused",
        reason: null,
      };
    let answer: PortableAnswer;
    if (q.kind === "binary") {
      const p = a[request.family === "systemone" ? "noul" : "probability"] as number;
      answer = {
        kind: "binary",
        nativeValue: p,
        selectedOptionId: p >= 0.5 ? "yes" : "no",
        distribution: null,
        confidence: {
          value: binaryMargin(p),
          source: "urim_derived",
          formula: "binary_margin_v1",
          nativeValue: null,
        },
      };
    } else {
      const options = q.kind === "choice" ? q.options : q.levels;
      const given = a["probabilities"] as Record<string, number> | Record<string, unknown>[];
      const unavailable =
        opts.unavailableSentinel === true && a["confidence"] === 0 && Object.keys(given).length === 0;
      const byId =
        request.family === "decisions"
          ? new Map(
              (given as Record<string, unknown>[]).map((p) => [
                p[q.kind === "choice" ? "value" : "label"],
                p["probability"] as number,
              ]),
            )
          : null;
      const distribution: Distribution | null = unavailable
        ? null
        : options.map((o, i) => ({
            optionId: o.id,
            probability:
              request.family === "systemone"
                ? (given as Record<string, number>)[q.kind === "choice" ? o.id : String(i)]!
                : byId!.get(o.id)!,
          }));
      const confidence: DecisionConfidence = {
        value: unavailable ? null : (a["confidence"] as number),
        source: unavailable ? null : "native",
        formula: unavailable ? null : "provider_unspecified",
        nativeValue: a["confidence"] as number,
      };
      if (q.kind === "choice")
        answer = {
          kind: "choice",
          nativeValue: a["choice"] as string,
          selectedOptionId: a["choice"] as string,
          distribution,
          confidence,
        };
      else {
        const max = distribution === null ? null : Math.max(...distribution.map((p) => p.probability));
        answer = {
          kind: "ordinal",
          nativeValue: a["score"] as number,
          selectedOptionId: distribution?.find((p) => p.probability === max)?.optionId ?? null,
          distribution,
          confidence,
        };
      }
    }
    return rejected.includes(q.id)
      ? {
          id: q.id,
          status: "abstained",
          reason: "quality_threshold",
          answer,
        }
      : {
          id: q.id,
          status: "answered",
          answer,
        };
  });
  const answered = outcomes.filter((o) => o.status === "answered").length;
  const complete = answered === outcomes.length;
  const projection: DecisionProjection = {
    acceptance: request.acceptance === "strict"
      ? { mode: "strict", status: complete ? "accepted" : "rejected" }
      : { mode: "partial", status: complete ? "accepted" : answered > 0 ? "partial" : "rejected" },
    outcomes,
    modelIdentity: {
      requested: request.model,
      returned: metadata.model,
      resolved: null,
    },
    usage: { inputTokens: metadata.input, outputTokens: metadata.output },
  };
  const captured = request.captureRaw ? { raw: structuredClone(body) } : {};
  return deepFreeze(
    projection.acceptance.status === "rejected"
      ? {
          ...base,
          ...captured,
          ok: false as const,
          projection,
          error: {
            type: "acceptance_failed" as const,
            message: "response did not meet explicit acceptance policy",
            tier: tier.id,
            ...(rid === null ? {} : { requestId: rid }),
          },
        }
      : {
          ...base,
          ...captured,
          ok: true as const,
          projection,
          error: null,
        },
  );
}
export type ResultParts = Omit<
  EnvelopeParts,
  "answers" | "raw" | "interpretFailed" | "providerUsage" | "attempts"
> & { readonly attempts: readonly DecisionAttempt[]; readonly decoded: DecodedReply };
export function buildDecisionResult(p: ResultParts): DecisionResult {
  const d = p.decoded;
  const attempts = Array.isArray(p.attempts) && isJsonValue(p.attempts) ? structuredClone(p.attempts) : [];
  const fail = (error: DecisionError): DecisionResult =>
    deepFreeze({
      ok: false as const,
      envelope: null,
      error,
      attempts,
    });
  if (d.projection === null)
    return fail(d.ok ? { type: "invalid_input", message: "missing decoded projection" } : d.error);
  if (
    d.tierId !== p.tier.id ||
    (!d.ok && d.error.type !== "acceptance_failed") ||
    d.ok !== (d.projection.acceptance.status !== "rejected")
  )
    return fail({ type: "invalid_input", message: "decoded context or acceptance is inconsistent" });
  if (
    !isJsonValue(d.projection) ||
    projectionIssues(d.projection).length > 0 ||
    (Object.hasOwn(d, "raw") && !isJsonValue(d.raw))
  )
    return fail({ type: "invalid_input", message: "invalid decoded projection or raw JSON" });
  if (
    !p.def.tiers.some((t) => t.id === p.tier.id) ||
    (p.def.tiers[0]?.id !== p.tier.id && !p.attempts.some((a) => a.tier !== p.tier.id && a.outcome !== "ok"))
  )
    return fail({
      type: "invalid_input",
      message: "tier or fallback history is not established by supplied metadata",
    });
  const metadata = {
    tier: p.tier,
    cuts: p.cuts,
    attempts: p.attempts,
    requestIds: p.requestIds,
  };
  if (!isJsonValue(metadata)) return fail({ type: "invalid_input", message: "invalid frame metadata JSON" });
  const snapshot = structuredClone(metadata);
  const base = buildEnvelope({
    ...p,
    ...snapshot,
    attempts: [],
    answers: {},
    providerUsage: { ...d.projection.usage, cost: null },
    requestIds: { ...snapshot.requestIds, ...(d.requestId === null ? {} : { [p.tier.id]: d.requestId }) },
    ...(Object.hasOwn(d, "raw") ? { raw: d.raw } : {}),
  });
  const { answers: _answers, interpretFailed: _interpret, envelope: _marker, ...frame } = base;
  const { acceptance, outcomes, modelIdentity } = d.projection;
  const prior = snapshot.attempts.filter((a) => a.tier !== p.tier.id);
  const first = prior.find((a) => a.tier === p.def.tiers[0]?.id) ?? prior[0];
  const fallback: DecisionFallback | null =
    p.def.tiers[0]?.id === p.tier.id
      ? null
      : {
          from: p.def.tiers[0]!.id,
          reason:
            first?.outcome === "skipped_unsupported"
              ? "unsupported"
              : first?.outcome === "skipped_budget"
                ? "budget"
                : first?.outcome === "ok" || first === undefined
                  ? "provider_unavailable"
                  : first.outcome,
          attempts: prior.length,
        };
  const envelope = {
    ...frame,
    attempts,
    fallback,
    acceptance,
    outcomes,
    modelIdentity,
    usage: base.usage,
    envelope: "urim/2" as const,
  };
  const read = readDecisionEnvelope(envelope);
  if (!read.ok)
    return fail({
      type: "invalid_input",
      message: "invalid decision envelope parts",
      issues: read.issues,
    });
  return deepFreeze({
    ok: d.ok,
    envelope: read.envelope,
    error: d.ok ? null : d.error,
    attempts,
  }) as DecisionResult;
}
