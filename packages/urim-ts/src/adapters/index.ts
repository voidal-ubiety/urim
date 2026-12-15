import { isRecordedTransport } from "../recorded-transport.ts";
import { descriptorContentHash } from "../lock.ts";
import { canonicalize, sha256 } from "../canonical.ts";
// A: real HTTP adapters (opt-in: `import { typesafeJev, openaiDecisions } from "@voidal-ubiety/urim/adapters"`).
// Nothing here runs unless you import it AND pass it to createClient. The credential arrives from the client,
// which reads the env var named by `credentialEnv` at send time. It is put in one request header and never
// logged, stored, or placed in any error message. fetch is injected (ClientDeps.fetch) so tests use a mock.
import {
  DESCRIPTORS,
  inactiveModelReason,
  isFastinoGlideScope,
  Provider,
  MICROSOFT_DECISIONS_PATH,
  cloudflareClefEndpoint,
  header,
  isCloudflareClefScope,
  isGeminiDecisionsScope,
  isMicrosoftDecisionsScope,
  microsoftDecisionsEndpoint,
  type Descriptor,
} from "../descriptors.ts";
import { UrimError, type ErrorType } from "../errors.ts";
import { classifyVendorReply } from "../classify.ts";
import type { Adapter } from "../testing.ts";
import type { DecisionAdapter } from "../execution.ts";
import { isRecord } from "../camps/shared.ts";
import type { CompiledRequest } from "../decision-types.ts";
import type { WireReply } from "../types.ts";
import { parseJsonBody, readJsonResponse } from "../wire-json.ts";

const headersOf = (h: Headers): Record<string, string> => {
  const out: Record<string, string> = {};
  h.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
};

const parseBody = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  } // non-JSON -> decoder reports nonconformant
};

// Documented Node/Undici identifiers, not broad TypeError or message-text heuristics.
const unavailable = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EPIPE",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "UND_ERR_SOCKET",
  "UND_ERR_RES_CONTENT_LENGTH_MISMATCH",
]);
const timedOut = new Set([
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);
const ownValue = (v: unknown, key: string): unknown =>
  v !== null && typeof v === "object" ? Object.getOwnPropertyDescriptor(v, key)?.value : undefined;
const transportType = (cause: unknown): "timeout" | "provider_unavailable" | undefined => {
  if (cause instanceof DOMException && cause.name === "TimeoutError") return "timeout";
  if (!(cause instanceof Error)) return undefined;
  const code =
    ownValue(cause, "code") ??
    (cause instanceof TypeError ? ownValue(ownValue(cause, "cause"), "code") : undefined);
  return typeof code !== "string"
    ? undefined
    : timedOut.has(code)
      ? "timeout"
      : unavailable.has(code)
        ? "provider_unavailable"
        : undefined;
};

function bodyForCompiledSend({ request, wire }: CompiledRequest): unknown {
  const body = wire.body;
  if (request.family !== "systemone" || !isRecord(body) || !isRecord(body.questions)) return body;

  let questions: Record<string, unknown> | undefined;
  for (const question of request.questions) {
    if (question.kind !== "choice") continue;
    const native = body.questions[question.id];
    if (!isRecord(native) || !isRecord(native.criteria)) continue;
    const keys = Object.keys(native.criteria);
    if (question.options.every((option, index) => option.id === keys[index])) continue;

    // JSON.stringify asks ownKeys for the member sequence. Give only this criteria
    // object the declared sequence before JS can enumerate integer keys numerically.
    const ordered = question.options.map((option) => option.id);
    const criteria = new Proxy(native.criteria, { ownKeys: () => ordered });
    questions ??= { ...body.questions };
    questions[question.id] = { ...native, criteria };
  }
  return questions === undefined ? body : { ...body, questions };
}

/** One adapter per descriptor whose URL needs no caller-supplied placeholders. */
export const httpAdapter = (d: Descriptor): Adapter & DecisionAdapter => {
  d = structuredClone(d);
  const auth = d.auth[0];
  if (auth === undefined || d.url.includes("{")) {
    throw new UrimError(
      "invalid_definition",
      `${d.provider}: descriptor needs URL/auth options this slice does not support`,
    );
  }
  const send = async (
    req: Parameters<Adapter["send"]>[0],
    io: Parameters<Adapter["send"]>[1],
    extra: Readonly<Record<string, string>> = {},
    compiled = false,
  ) => {
    if (io.signal.aborted) throw new UrimError("cancelled", "aborted before send", { tier: req.tierId });
    if (!isRecordedTransport(io.fetch) && isRecord(req.body) && typeof req.body.model === "string") {
      const reason = inactiveModelReason(d.provider, req.body.model);
      if (reason) throw new UrimError("invalid_definition", reason, { tier: req.tierId });
    }
    if (io.credential === "") {
      throw new UrimError("auth", `missing credential: set ${auth.env}`, { tier: req.tierId });
    }
    if (
      typeof io.credential !== "string" ||
      io.credential.trim() !== io.credential ||
      !/^[\x20-\x7e]+$/.test(io.credential)
    ) {
      throw new UrimError("auth", `invalid credential: check the provider override or ${auth.env}`, {
        tier: req.tierId,
      });
    }
    const started = Date.now();
    const body = JSON.stringify(req.body); // serialization/configuration failures are outside the I/O classifier
    let res: Response | undefined, parsed: unknown;
    try {
      res = await io.fetch(req.url, {
        method: "POST",
        ...(compiled ? { redirect: "error" as const } : {}),
        headers: {
          ...extra,
          "content-type": "application/json",
          [auth.header]: auth.scheme === null ? io.credential : `${auth.scheme} ${io.credential}`,
        },
        body,
        signal: io.signal,
      });
      parsed = compiled ? await readJsonResponse(res) : parseBody(await res.text());
      if (io.signal.aborted) throw io.signal.reason;
    } catch (cause) {
      let type: ErrorType | undefined = io.signal.aborted ? "cancelled" : transportType(cause);
      if (type === undefined) throw cause;
      const headers = res === undefined ? {} : headersOf(res.headers);
      const status =
        res !== undefined && Number.isInteger(res.status) && res.status >= 100 && res.status <= 599
          ? res.status
          : undefined;
      const observed =
        status === undefined
          ? undefined
          : classifyVendorReply(d, {
              status,
              headers,
              body: null,
              latencyMs: Date.now() - started,
            });
      if (type !== "cancelled" && observed?.type != null) type = observed.type;
      const requestId = d.requestIdHeader === null ? undefined : header(headers, d.requestIdHeader);
      throw new UrimError(
        type,
        type === "cancelled" ? "transport cancelled" : "transport failed while sending or receiving",
        {
          tier: req.tierId,
          cause,
          ...(status === undefined ? {} : { status }),
          ...(requestId === undefined ? {} : { requestId }),
          ...(observed?.retryAfterMs === undefined ? {} : { retryAfterMs: observed.retryAfterMs }),
        },
      );
    }
    return {
      status: res.status,
      headers: headersOf(res.headers),
      body: parsed,
      latencyMs: Date.now() - started,
    };
  };
  const revision = `urim/http-${d.camp === "systemone" ? 3 : 2}/${descriptorContentHash(d)}`;
  return Object.freeze({
    revision,
    provider: d.provider,
    credentialEnv: auth.env,
    send,
    sendCompiled: (compiled, io) => sendCompiled(compiled, io),
  });
  function sendCompiled(
    compiled: Parameters<DecisionAdapter["sendCompiled"]>[0],
    io: Parameters<DecisionAdapter["sendCompiled"]>[1],
  ): Promise<WireReply> {
    return send({ ...compiled.wire, body: bodyForCompiledSend(compiled) }, io, compiled.wire.headers, true);
  }
};

/** TypeSafe Jev, systemone camp. Bearer TYPESAFE_API_KEY -> https://api.typesafe.ai/v1/systemone */
export const typesafeJev = (): Adapter & DecisionAdapter => httpAdapter(DESCRIPTORS["typesafe"]!);
/** OpenAI, decisions camp. Bearer OPENAI_API_KEY -> https://api.openai.com/v1/decisions */
export const openaiDecisions = (): Adapter & DecisionAdapter => httpAdapter(DESCRIPTORS["openai"]!);

/** Opt in to the Gemini Decisions profile that serializes JSON object state as text. */
export function geminiDecisions({ inputMode }: { readonly inputMode: "json-text" }): DecisionAdapter {
  if (inputMode !== "json-text")
    throw new UrimError("invalid_definition", "Gemini Decisions requires explicit JSON text input");
  const transport = httpAdapter(DESCRIPTORS["google"]!);
  return Object.freeze({
    provider: "google",
    credentialEnv: "GOOGLE_API_KEY",
    fallbackCredentialEnv: "GEMINI_API_KEY",
    revision: transport.revision + "/gemini-json-text-1",
    sendCompiled(compiled: CompiledRequest, io: Parameters<DecisionAdapter["sendCompiled"]>[1]) {
      if (
        !isGeminiDecisionsScope("google", compiled.request.model, compiled.wire.url, compiled.apiVersion) ||
        compiled.request.family !== "systemone"
      ) {
        throw new UrimError(
          "invalid_definition",
          "routing target differs from the scoped Gemini Decisions API",
          { tier: compiled.wire.tierId },
        );
      }
      return transport.sendCompiled(compiled, io);
    },
  });
}

function scopedSystemOneBody(
  body: unknown,
  model: string,
): body is { questions: Record<string, unknown> } {
  return (
    isRecord(body) &&
    body.model === model &&
    isRecord(body.state) &&
    isRecord(body.questions) &&
    Object.keys(body).length === 3
  );
}

/** Opt in to hosted GLiDE for a single text Choice. */
export function fastinoGlide(): DecisionAdapter {
  const transport = httpAdapter(DESCRIPTORS[Provider.Fastino]!);
  return Object.freeze({
    provider: transport.provider,
    credentialEnv: "FASTINO_API_KEY",
    revision: transport.revision + "/glide-choice-1",
    sendCompiled(compiled: CompiledRequest, io: Parameters<DecisionAdapter["sendCompiled"]>[1]) {
      const { request, wire, apiVersion } = compiled;
      const body = wire.body;
      const [question] = request.questions;
      if (
        wire.path !== "/v1/systemone" ||
        wire.camp !== "systemone" ||
        request.family !== "systemone" ||
        !isFastinoGlideScope(request.model, wire.url, apiVersion, wire.headers, request.questions) ||
        !scopedSystemOneBody(body, request.model) ||
        !question
      ) {
        throw new UrimError("invalid_definition", "Expected a hosted Fastino GLiDE Choice request", {
          tier: wire.tierId,
        });
      }
      const native = body.questions[question.id];
      if (Object.keys(body.questions).length !== 1 || !isRecord(native) || native.type !== "choice") {
        throw new UrimError("invalid_definition", "Expected one GLiDE Choice question", { tier: wire.tierId });
      }
      return transport.sendCompiled(compiled, io);
    },
  });
}

/** Use the account-scoped Workers AI REST endpoint for Clef Flash JSON decisions. */
export function cloudflareClef({
  accountId,
}: {
  readonly accountId: string;
}): DecisionAdapter & { readonly endpoint: string } {
  const endpoint = cloudflareClefEndpoint(accountId);
  if (endpoint === null)
    throw new UrimError(
      "invalid_definition",
      "Cloudflare requires a 32-character lowercase hexadecimal account ID",
    );
  const transport = httpAdapter({ ...DESCRIPTORS["cloudflare"]!, url: endpoint });
  const path = new URL(endpoint).pathname;
  return Object.freeze({
    provider: "cloudflare",
    credentialEnv: "CLOUDFLARE_AUTH_TOKEN",
    endpoint,
    revision: transport.revision + "/clef-flash-rest-1",
    sendCompiled(compiled: CompiledRequest, io: Parameters<DecisionAdapter["sendCompiled"]>[1]) {
      const { request, wire, apiVersion } = compiled;
      if (
        wire.url !== endpoint ||
        wire.path !== path ||
        wire.camp !== "systemone" ||
        request.family !== "systemone" ||
        !isCloudflareClefScope("cloudflare", request.model, wire.url, apiVersion) ||
        Object.keys(wire.headers).length !== 0
      ) {
        throw new UrimError(
          "invalid_definition",
          "routing target differs from the scoped Cloudflare Clef Flash REST API",
          { tier: wire.tierId },
        );
      }
      if (!scopedSystemOneBody(wire.body, request.model)) {
        throw new UrimError(
          "invalid_definition",
          "Cloudflare Clef Flash requires a matching model and a JSON decision body",
          { tier: wire.tierId },
        );
      }
      return transport.sendCompiled(compiled, io);
    },
  });
}

export type MicrosoftDecisionsOptions = {
  readonly resourceEndpoint: string;
  readonly deployment: string;
} & (
  | { readonly auth?: "api-key"; readonly getToken?: never }
  | {
      readonly auth: "entra";
      readonly getToken?: (scope: string, signal: AbortSignal) => string | Promise<string>;
    }
);

const microsoftTokenScope = "https://cognitiveservices.azure.com/.default";

/** Send text and JSON decisions to an existing Microsoft-Decision-1.1 deployment. */
export function microsoftDecisions({
  resourceEndpoint,
  deployment,
  auth = "api-key",
  getToken,
}: MicrosoftDecisionsOptions): DecisionAdapter & { readonly endpoint: string } {
  const endpoint = microsoftDecisionsEndpoint(resourceEndpoint);
  const descriptor = DESCRIPTORS["microsoft"]!;
  const credential = descriptor.auth.find(
    (spec) => spec.header === (auth === "api-key" ? "api-key" : "authorization"),
  );
  if (
    endpoint === null ||
    typeof deployment !== "string" ||
    !deployment ||
    /[^A-Za-z0-9_.-]/.test(deployment) ||
    (auth !== "api-key" && auth !== "entra") ||
    credential === undefined ||
    (getToken !== undefined && (auth !== "entra" || typeof getToken !== "function"))
  ) {
    throw new UrimError(
      "invalid_definition",
      "Microsoft Decisions requires a direct Foundry resource, deployment and valid auth mode",
    );
  }
  const transport = httpAdapter({
    ...descriptor,
    url: endpoint,
    auth: [credential],
    requestIdHeader: "apim-request-id",
  });
  const revision =
    transport.revision +
    "/foundry-1/" +
    sha256(canonicalize({ deployment, refresh: getToken !== undefined }));
  return Object.freeze({
    provider: "microsoft",
    endpoint,
    revision,
    ...(getToken === undefined ? { credentialEnv: credential.env } : {}),
    async sendCompiled(compiled: CompiledRequest, io: Parameters<DecisionAdapter["sendCompiled"]>[1]) {
      const { request, wire, apiVersion } = compiled;
      if (
        wire.url !== endpoint ||
        wire.path !== MICROSOFT_DECISIONS_PATH ||
        wire.camp !== "systemone" ||
        request.family !== "systemone" ||
        request.model !== deployment ||
        !isMicrosoftDecisionsScope("microsoft", wire.url, apiVersion) ||
        Object.keys(wire.headers).length !== 0 ||
        !scopedSystemOneBody(wire.body, deployment)
      ) {
        throw new UrimError(
          "invalid_definition",
          "routing target differs from the scoped Microsoft Foundry deployment",
          { tier: wire.tierId },
        );
      }
      if (io.signal.aborted) throw new UrimError("cancelled", "aborted before send", { tier: wire.tierId });
      if (getToken === undefined || io.credentialOverride) return transport.sendCompiled(compiled, io);

      let token: string;
      try {
        token = await getToken(microsoftTokenScope, io.signal);
      } catch {
        throw new UrimError("auth", "Microsoft Entra token acquisition failed", { tier: wire.tierId });
      }
      return transport.sendCompiled(compiled, { ...io, credential: token });
    },
  });
}

export type SageMakerInvokeInput = {
  readonly EndpointName: string;
  readonly ContentType: "application/json";
  readonly Accept: "application/json";
  readonly Body: Uint8Array;
};
type SageMakerMetadata = {
  readonly httpStatusCode?: number | undefined;
  readonly requestId?: string | undefined;
};
export type SageMakerInvokeOutput = {
  readonly Body?: Uint8Array | undefined;
  readonly ContentType?: string | undefined;
  readonly $metadata?: SageMakerMetadata | undefined;
};
export type SageMakerDeciderOptions = {
  readonly region: string;
  readonly endpointName: string;
  /** A non-secret identifier for the application's approved account and deployment revision. */
  readonly deploymentId: string;
  readonly invokeEndpoint: (
    request: SageMakerInvokeInput,
    context: {
      readonly region: string;
      readonly signal: AbortSignal;
    },
  ) => Promise<SageMakerInvokeOutput>;
};

const awsAuthErrors = new Set([
  "AccessDenied",
  "AccessDeniedException",
  "CredentialsProviderError",
  "ExpiredToken",
  "ExpiredTokenException",
  "IncompleteSignature",
  "InvalidClientTokenId",
  "InvalidSignatureException",
  "NoCredentialsError",
  "PartialCredentialsError",
  "UnrecognizedClientException",
]);
const awsTimeoutErrors = new Set([
  "ConnectTimeoutError",
  "ReadTimeoutError",
  "RequestTimeout",
  "RequestTimeoutException",
  "TimeoutError",
]);
const maxSageMakerRequestBytes = 6_291_456;

const awsStatus = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined;
const awsRequestId = (value: unknown): string | undefined =>
  typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value) ? value : undefined;

function sagemakerError(cause: unknown, tier: string): UrimError {
  const error = isRecord(cause) ? cause : {};
  const metadata = isRecord(error.$metadata) ? error.$metadata : {};
  const status = awsStatus(metadata.httpStatusCode);
  const requestId = awsRequestId(metadata.requestId);
  const name = typeof error.name === "string" ? error.name : "";
  const innerStatus = name === "ModelError" ? awsStatus(error.OriginalStatusCode) : undefined;
  const code = innerStatus !== undefined && innerStatus >= 400 ? innerStatus : status;
  let type: ErrorType = "internal";
  if (awsAuthErrors.has(name) || code === 401 || code === 403) type = "auth";
  else if (code === 408 || code === 504 || awsTimeoutErrors.has(name)) type = "timeout";
  else if (name === "ModelNotReadyException" || (code !== undefined && code >= 500))
    type = "provider_unavailable";
  else if (code === 429) type = "rate_limited";
  else if (code !== undefined && code >= 400) type = "invalid_request";
  const message =
    innerStatus !== undefined && innerStatus >= 400
      ? `SageMaker model returned HTTP ${innerStatus}`
      : "SageMaker runtime invocation failed";
  return new UrimError(type, message, {
    tier,
    ...(status === undefined ? {} : { status }),
    ...(requestId === undefined ? {} : { requestId }),
  });
}

/** Use an existing SageMaker Runtime client so credential resolution and signing stay with AWS. */
export function sagemakerDecider({
  region,
  endpointName,
  deploymentId,
  invokeEndpoint,
}: SageMakerDeciderOptions): DecisionAdapter & { readonly endpoint: string } {
  if (
    typeof region !== "string" ||
    !/^[a-z]{2}(?:-[a-z0-9]+)+-[1-9][0-9]*$/.test(region) ||
    typeof endpointName !== "string" ||
    endpointName.length > 63 ||
    !/^[A-Za-z0-9](?:-*[A-Za-z0-9])*$/.test(endpointName) ||
    typeof deploymentId !== "string" ||
    !deploymentId.trim() ||
    deploymentId.length > 256 ||
    typeof invokeEndpoint !== "function"
  ) {
    throw new UrimError(
      "invalid_definition",
      "SageMaker requires a region, endpoint name, deployment ID and runtime invocation",
    );
  }
  const domain = region.startsWith("cn-") ? "amazonaws.com.cn" : "amazonaws.com";
  const endpoint = `https://runtime.sagemaker.${region}.${domain}/endpoints/${endpointName}/invocations`;
  const revision = `urim/sagemaker-1/${sha256(canonicalize([region, endpointName, deploymentId]))}`;
  return Object.freeze({
    provider: "aws",
    endpoint,
    revision,
    async sendCompiled(
      compiled: CompiledRequest,
      io: Parameters<DecisionAdapter["sendCompiled"]>[1],
    ): Promise<WireReply> {
      const { wire, request, apiVersion } = compiled;
      if (
        wire.url !== endpoint ||
        request.family !== "systemone" ||
        apiVersion !== null ||
        Object.keys(wire.headers).length
      ) {
        throw new UrimError(
          "invalid_definition",
          "routing target differs from the scoped SageMaker invocation",
          { tier: wire.tierId },
        );
      }
      if (io.signal.aborted)
        throw new UrimError("cancelled", "SageMaker invocation cancelled", { tier: wire.tierId });
      const body = bodyForCompiledSend(compiled) as { state: unknown; questions: unknown };
      const bytes = new TextEncoder().encode(
        JSON.stringify({ state: body.state, questions: body.questions }),
      );
      if (bytes.byteLength > maxSageMakerRequestBytes) {
        throw new UrimError("invalid_input", "SageMaker request exceeds the runtime body limit", {
          tier: wire.tierId,
        });
      }
      const started = Date.now();
      let response: SageMakerInvokeOutput;
      try {
        response = await invokeEndpoint(
          {
            EndpointName: endpointName,
            Body: bytes,
            ContentType: "application/json",
            Accept: "application/json",
          },
          { region, signal: io.signal },
        );
      } catch (cause) {
        if (io.signal.aborted)
          throw new UrimError("cancelled", "SageMaker invocation cancelled", { tier: wire.tierId });
        throw sagemakerError(cause, wire.tierId);
      }
      if (io.signal.aborted)
        throw new UrimError("cancelled", "SageMaker invocation cancelled", { tier: wire.tierId });
      const requestId = awsRequestId(response?.$metadata?.requestId);
      const status = awsStatus(response?.$metadata?.httpStatusCode) ?? 200;
      const media = typeof response?.ContentType === "string" ? response.ContentType : null;
      const parsed = response?.Body instanceof Uint8Array ? parseJsonBody(response.Body, media) : null;
      const bodyForScope = isRecord(parsed) && parsed.model !== request.model ? null : parsed;
      return {
        status,
        headers: requestId === undefined ? {} : { "x-amzn-requestid": requestId },
        body: bodyForScope,
        latencyMs: Date.now() - started,
      };
    },
  });
}
