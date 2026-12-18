// D: provider descriptors. Pure data, one row per vendor, every value taken from
// public vendor docs (checked 2026-10-28 EDT). The camp is chosen by BODY vocabulary,
// never by URL path: Perplexity and Inception post the systemone body to a `/v1/decisions` path.
// Anything the research marks UNKNOWN is null here and tagged TODO(vendor-fact); null means "use the
// conservative generic behaviour", never a guess.
import type { ErrorType } from "./errors.ts";
import type { Question } from "./question.ts";
import type { Camp, Tier } from "./types.ts";

/** How the credential travels. `env` is the NAME of the variable; the value is read at send time only. */
export type AuthSpec = {
  readonly header: string;
  readonly scheme: "Bearer" | null;
  readonly env: string;
};

/** wire = the `model` string we send; answeredAs = response `model` values that still mean this tier. */
export type ModelSpec = { readonly wire: string; readonly answeredAs: readonly string[] };

/** 429/503 bodies that carry `error.code`; matched before the status map. */
export type CodeRule = { readonly status: number; readonly codes: Readonly<Record<string, ErrorType>> };

export type ErrorMap = {
  readonly byStatus: Readonly<Record<number, ErrorType>>;
  readonly byCode: readonly CodeRule[];
  /** Headers that, when present, make a non-2xx reply retryable later (exposed as retryAfterMs). */
  readonly retryHeaders: readonly string[];
};

export type Descriptor = {
  readonly provider: string;
  readonly camp: Camp;
  /** URL template. `{endpoint}`, `{account_id}`, `{model}` are filled by the adapter from options/tier. */
  readonly url: string;
  readonly auth: readonly AuthSpec[];
  /** "registry": tier.model maps through `models`. "deployment": wire model is the caller's deployment name. */
  readonly modelNaming: "registry" | "deployment";
  readonly models: Readonly<Record<string, ModelSpec>>;
  /** Response header carrying the served model, when the vendor documents one (Fastino). */
  readonly servedModelHeader: string | null;
  readonly requestIdHeader: string | null;
  readonly errors: ErrorMap;
  readonly sources: readonly string[];
  /** Set only for a provider documented to send `confidence: 0` with empty `probabilities` as an "unavailable"
   *  sentinel (e.g. a gateway); such answers then decode as confidence null. No shipped descriptor sets it. */
  readonly confidenceUnavailableSentinel?: true;
};

/** Generic map for undocumented vendors (unchanged from slice 1). */
export const GENERIC_ERRORS: ErrorMap = {
  byStatus: {
    401: "auth",
    403: "auth",
    408: "timeout",
    429: "rate_limited",
    504: "timeout",
  },
  byCode: [],
  retryHeaders: ["retry-after"],
};

const bearer = (env: string): AuthSpec => ({
  header: "authorization",
  scheme: "Bearer",
  env,
});

/** Built-in identities. Model and endpoint support comes from a scoped capability profile. */
export const Provider = Object.freeze({
  TypeSafe: "typesafe",
  OpenAI: "openai",
  LiquidAI: "liquid",
  Google: "google",
  AWS: "aws",
  Cloudflare: "cloudflare",
  Fastino: "fastino",
  Perplexity: "perplexity",
} as const);

export const ORDERED_HTTP_PROVIDERS = Object.freeze([
  Provider.TypeSafe,
  Provider.OpenAI,
  Provider.LiquidAI,
  Provider.Perplexity,
] as const);

const FASTINO_GLIDE_MODEL = "fastino/GLiDE";
const FASTINO_GLIDE_ENDPOINT = "https://api.fastino.ai/v1/systemone";

export function isFastinoGlideScope(
  model: string,
  url: string,
  apiVersion: string | null,
  headers: Readonly<Record<string, string>>,
  questions: readonly Question[],
): boolean {
  return (
    model === FASTINO_GLIDE_MODEL &&
    url === FASTINO_GLIDE_ENDPOINT &&
    apiVersion === null &&
    Object.keys(headers).length === 0 &&
    questions.length === 1 &&
    questions[0]?.kind === "choice"
  );
}

export const GEMINI_DECISIONS_ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/decisions";
export const GEMINI_DECISIONS_MODEL = "gemini-decision-1";
export const GEMINI_DECISIONS_API_VERSION = "v1beta";
export const isGeminiDecisionsScope = (
  provider: string,
  model: string,
  url: string,
  version: string | null,
): boolean =>
  provider === Provider.Google &&
  model === GEMINI_DECISIONS_MODEL &&
  url === GEMINI_DECISIONS_ENDPOINT &&
  version === GEMINI_DECISIONS_API_VERSION;

export const CLOUDFLARE_CLEF_FLASH_MODEL = "clef-flash";
const cloudflareAccountPrefix = "https://api.cloudflare.com/client/v4/accounts/";
export const cloudflareClefEndpoint = (accountId: string): string | null =>
  typeof accountId === "string" && accountId.length === 32 && !/[^a-f0-9]/.test(accountId)
    ? `${cloudflareAccountPrefix}${accountId}/ai/run/@cf/cloudflare/${CLOUDFLARE_CLEF_FLASH_MODEL}`
    : null;

export const isCloudflareClefScope = (
  provider: string,
  model: string,
  url: string,
  version: string | null,
): boolean =>
  provider === Provider.Cloudflare &&
  model === CLOUDFLARE_CLEF_FLASH_MODEL &&
  version === "v4" &&
  cloudflareClefEndpoint(url.slice(cloudflareAccountPrefix.length, cloudflareAccountPrefix.length + 32)) ===
    url;

// Exact D1 selectors reviewed for the System One images array. A family prefix is insufficient.
const liquidImageModels = Object.freeze(["d1.2", "d1.3", "d1.3-ultra"]);

const jevPins = ["jev-1.14.0", "jev-1.13.0", "jev-1.16.0"];

// Direct requests echo the exact selector, including the optional prefix.
// https://docs.perplexity.ai/docs/decisions/guardian#models (2026-12-18)
const guardianModels = [
  "guardian-1-decider",
  "guardian-decider-latest",
  "perplexity/guardian-1-decider",
  "perplexity/guardian-decider-latest",
];

export const isGuardianModel = (provider: string, model: string): boolean =>
  provider === Provider.Perplexity && guardianModels.includes(model);

// Direct Decision API selectors. Keep discovery separate from descriptor hashes and capability grants.
const catalog = new Map<string, readonly string[]>([
  [Provider.TypeSafe, Object.freeze(["jev-latest", "jev-preview", ...jevPins])],
  [Provider.OpenAI, Object.freeze(["gpt-6-luna"])],
  [Provider.LiquidAI, liquidImageModels],
  [Provider.Perplexity, Object.freeze([
    "pplx-decider-v1.3",
    "pplx-decider-flash-v1.3",
    "pplx-decider-latest",
    "pplx-decider-flash-latest",
    "perplexity/pplx-decider-latest",
    "perplexity/pplx-decider-flash-latest",
    "pplx-decider-v1.2",
    "pplx-decider-v1-27b",
    "pplx-decider-v1.1-27b",
    ...guardianModels,
  ])],
]);

/** Reviewed direct selectors in this package. Each operation still needs a scoped routing target. */
export function decisionModels(provider: string): readonly string[] {
  return catalog.get(provider) ?? [];
}

/** Only explicit lifecycle decisions block a caller pin. Never substitute a model. */
export function inactiveModelReason(provider: string, model: string): string | undefined {
  const name = model.trim().toLowerCase();
  if (provider.trim().toLowerCase() === "microsoft" || /^(?:microsoft\/|microsoft-decision(?:-|$))/.test(name))
    return "This provider or model is outside the supported scope.";
  if (provider === Provider.LiquidAI) {
    if (name === "d1" || name === "d1.1") return `Liquid ${name} is deprecated. Review d1.2.`;
    if (name === "d1-ultra") return "Liquid d1-ultra is deprecated. Review d1.3-ultra.";
    if (name === "d1.2-ultra") return "Liquid d1.2-ultra is on hold pending lifecycle confirmation.";
  }
  if (provider === Provider.Perplexity && name.replace(/^perplexity\//, "") === "pplx-decider-flash-v1.2")
    return "Perplexity pplx-decider-flash-v1.2 is deprecated. Review pplx-decider-flash-v1.3 or pplx-decider-flash-latest.";
  return undefined;
}

export const DESCRIPTORS: Readonly<Record<string, Descriptor>> = {
  google: {
    provider: "google",
    camp: "systemone",
    url: GEMINI_DECISIONS_ENDPOINT,
    auth: [
      {
        header: "x-goog-api-key",
        scheme: null,
        env: "GOOGLE_API_KEY",
      },
    ],
    modelNaming: "registry",
    models: {},
    servedModelHeader: null,
    requestIdHeader: null,
    errors: { ...GENERIC_ERRORS, byStatus: { ...GENERIC_ERRORS.byStatus, 413: "limit_exceeded" } },
    sources: [
      "https://aistudio.google.com/api-reference/decisions/create-decision",
      "https://aistudio.google.com/docs/api-key",
    ],
  },
  typesafe: {
    provider: "typesafe",
    camp: "systemone",
    url: "https://api.typesafe.ai/v1/systemone",
    auth: [bearer("TYPESAFE_API_KEY")],
    modelNaming: "registry",
    // Historical descriptor hashed by existing locks. See explicitModelSpec for current bindings.
    models: {
      "jev@1.14.0": { wire: "jev-1.14.0", answeredAs: ["jev-1.14.0"] },
      "jev@1.13.0": { wire: "jev-1.13.0", answeredAs: ["jev-1.13.0"] },
      "jev-latest": { wire: "jev-latest", answeredAs: ["jev-1.14.0"] },
      "jev-preview": { wire: "jev-preview", answeredAs: ["jev-1.14.0"] },
    },
    servedModelHeader: null,
    requestIdHeader: null, // TODO(vendor-fact): header name unknown; SDK exposes result.request_id (S6)
    // S3: 529 Overloaded. 400 max_tokens_exceeded body shape unknown -> stays invalid_request.
    errors: { ...GENERIC_ERRORS, byStatus: { ...GENERIC_ERRORS.byStatus, 529: "provider_unavailable" } },
    sources: [
      "https://docs.typesafe.ai/api/system-one",
      "https://docs.typesafe.ai/models",
      "https://docs.typesafe.ai/api/errors.md",
    ],
  },
  openai: {
    provider: "openai",
    camp: "decisions",
    url: "https://api.openai.com/v1/decisions",
    auth: [bearer("OPENAI_API_KEY")],
    modelNaming: "registry",
    models: { "gpt-6-luna": { wire: "gpt-6-luna", answeredAs: ["gpt-6-luna"] } }, // O1: only gpt-6-luna; versioned response ids TODO(vendor-fact)
    servedModelHeader: null,
    requestIdHeader: "x-request-id", // O5
    errors: {
      // O4: distinguish quota from rate limit via error.code
      byStatus: { ...GENERIC_ERRORS.byStatus, 503: "provider_unavailable" },
      byCode: [
        {
          status: 429,
          codes: {
            credit_balance_exhausted: "quota_exceeded",
            organization_spend_limit_exceeded: "quota_exceeded",
            project_spend_limit_exceeded: "quota_exceeded",
            organization_usage_limit_exceeded: "quota_exceeded",
          },
        },
      ],
      retryHeaders: ["retry-after"],
    },
    sources: [
      "https://developers.openai.com/api/reference/typescript/resources/decisions/methods/create/index.md",
      "https://developers.openai.com/api/docs/guides/error-codes.md",
      "https://developers.openai.com/api/reference/overview.md",
    ],
  },
  cloudflare: {
    provider: "cloudflare",
    camp: "systemone",
    url: "https://api.cloudflare.com/client/v4/accounts/{account_id}/ai/run/@cf/cloudflare/{model}",
    auth: [bearer("CLOUDFLARE_AUTH_TOKEN")],
    modelNaming: "registry",
    models: {
      clef: { wire: "clef", answeredAs: ["clef"] },
      "clef-flash": { wire: "clef-flash", answeredAs: ["clef-flash"] },
    },
    servedModelHeader: null,
    requestIdHeader: null, // TODO(vendor-fact): REST envelope, errors, request id
    errors: GENERIC_ERRORS,
    sources: ["https://developers.cloudflare.com/workers-ai/models/clef/"],
  },
  liquid: {
    provider: "liquid",
    camp: "systemone",
    url: "https://api.liquid.ai/decisions/v1/systemone",
    auth: [bearer("LIQUID_API_KEY")],
    modelNaming: "registry",
    models: {},
    servedModelHeader: null,
    requestIdHeader: null,
    errors: GENERIC_ERRORS, // TODO(vendor-fact)
    sources: ["https://docs.liquid.ai/lfm/models/d1"],
  },
  perplexity: {
    provider: "perplexity",
    camp: "systemone",
    url: "https://api.perplexity.ai/v1/decisions", // systemone BODY
    auth: [bearer("PERPLEXITY_API_KEY")],
    modelNaming: "registry",
    models: {
      // Perplexity documents alias echoes. Keep v1.2 replies covered by the legacy alias checks.
      "pplx-decider-latest": {
        wire: "pplx-decider-latest",
        answeredAs: ["pplx-decider-latest", "pplx-decider-v1.3", "pplx-decider-v1.2"],
      },
      "pplx-decider-flash-latest": {
        wire: "pplx-decider-flash-latest",
        answeredAs: ["pplx-decider-flash-latest", "pplx-decider-flash-v1.3", "pplx-decider-flash-v1.2"],
      },
    },
    servedModelHeader: null,
    requestIdHeader: "x-request-id", // P1 (absent on 401/404)
    errors: GENERIC_ERRORS, // P1: branch on HTTP status, not code; quota vs rate TODO(vendor-fact)
    sources: ["https://docs.perplexity.ai/api-reference/decisions-post"],
  },
  fastino: {
    provider: "fastino",
    camp: "systemone",
    url: FASTINO_GLIDE_ENDPOINT,
    auth: [
      {
        header: "x-api-key",
        scheme: null,
        env: "FASTINO_API_KEY",
      },
      bearer("FASTINO_API_KEY"),
    ],
    modelNaming: "registry",
    models: { GLiDE: { wire: FASTINO_GLIDE_MODEL, answeredAs: ["glide", FASTINO_GLIDE_MODEL] } }, // F2
    servedModelHeader: "x-fastino-served-model",
    requestIdHeader: null, // TODO(vendor-fact): request id
    errors: {
      byStatus: {
        ...GENERIC_ERRORS.byStatus,
        402: "quota_exceeded",
        425: "provider_unavailable",
      },
      byCode: [],
      retryHeaders: ["retry-after", "x-should-retry"],
    }, // F1
    sources: ["https://docs.fastino.ai/openapi.json", "https://docs.fastino.ai/inference/systemone.md"],
  },
  aws: {
    provider: "aws",
    camp: "systemone",
    url: "https://runtime.sagemaker.{region}.amazonaws.com/endpoints/{endpoint}/invocations",
    auth: [],
    modelNaming: "deployment",
    models: {},
    servedModelHeader: null,
    requestIdHeader: "x-amzn-requestid",
    errors: GENERIC_ERRORS,
    sources: ["https://docs.aws.amazon.com/sagemaker/latest/APIReference/API_runtime_InvokeEndpoint.html"],
  },
  inception: {
    provider: "inception",
    camp: "systemone",
    url: "https://api.inceptionlabs.ai/v1/decisions", // systemone BODY
    auth: [bearer("INCEPTION_API_KEY")],
    modelNaming: "registry",
    models: {},
    servedModelHeader: null,
    requestIdHeader: null,
    errors: GENERIC_ERRORS, // TODO(vendor-fact)
    sources: ["https://docs.inceptionlabs.ai/capabilities/decisions.md"],
  },
};

/** Fallback descriptor for providers we have no facts for: generic errors, wire model = tier model. */
const genericFor = (tier: Tier): Descriptor => ({
  provider: tier.provider,
  camp: tier.camp,
  url: "",
  auth: [],
  modelNaming: "registry",
  models: {},
  servedModelHeader: null,
  requestIdHeader: null,
  errors: GENERIC_ERRORS,
  sources: [],
});

export const descriptorFor = (tier: Tier): Descriptor => DESCRIPTORS[tier.provider] ?? genericFor(tier);

// Keep reviewed aliases separate from the transport hash. Preserve the previous
// preview response for stored replays. https://docs.typesafe.ai/models (2026-12-18)
export function explicitModelSpec(d: Descriptor, tier: Tier): ModelSpec | undefined {
  if (d === DESCRIPTORS[Provider.TypeSafe]) {
    if (tier.model === "jev-preview") return { wire: tier.model, answeredAs: ["jev-1.16.0", "jev-1.14.0"] };
    const wire = tier.model === "jev" ? `jev-${tier.version}` : tier.model;
    if (jevPins.includes(wire)) return { wire, answeredAs: [wire] };
  }
  if (d === DESCRIPTORS[Provider.Perplexity] && isGuardianModel(tier.provider, tier.model))
    return { wire: tier.model, answeredAs: [tier.model] };
  const versioned = `${tier.model}@${tier.version}`;
  if (Object.hasOwn(d.models, versioned)) return d.models[versioned];
  return Object.hasOwn(d.models, tier.model) ? d.models[tier.model] : undefined;
}

export const modelSpecFor = (d: Descriptor, tier: Tier): ModelSpec =>
  explicitModelSpec(d, tier) ?? { wire: tier.model, answeredAs: [tier.model] };

/** Lowercase-insensitive header read. */
export const header = (headers: Readonly<Record<string, string>>, name: string): string | undefined => {
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name);
  return key === undefined ? undefined : headers[key];
};

export const jevImageHeader = "typesafe-danger-zone-images";
export function nativeImageBinding(provider: string, model: string) {
  if (provider === Provider.TypeSafe && ["jev-preview", "jev-1.14.0", "jev-1.16.0"].includes(model)) return "asset";
  if (isGuardianModel(provider, model)) return "image_url";
  if (provider === Provider.LiquidAI && liquidImageModels.includes(model)) return "images";
  if (provider === "openai" && model === "gpt-6-luna") return "content";
  return null;
}
