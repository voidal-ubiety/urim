/** Pure compilation under explicit caller-reviewed capability data; never dispatch or account attestation. */
import type { Question } from "./question.ts";
import type { DefinitionV2 } from "./decision-definition.ts";
import { defineDecisionV2 } from "./decision-definition.ts";
import type { CapabilityProfile, CompileResultV2, ErrorV2, RequestV2 } from "./decision-types.ts";
import {
  nativeImageBinding,
  jevImageHeader,
  DESCRIPTORS,
  MICROSOFT_DECISIONS_PATH,
  isCloudflareClefScope,
  isGeminiDecisionsScope,
  isMicrosoftDecisionsScope,
} from "./descriptors.ts";
import { canonicalize, sha256 } from "./canonical.ts";
import { deepFreeze } from "./freeze.ts";
import { isRecord } from "./camps/shared.ts";
import { jsonV2, countV2, oneOfV2 } from "./envelope-reader.ts";
import { requestIssueV2 } from "./request-validation.ts";
import { CapabilityProfileVersion, RequestAdapterRevision } from "./vocabulary.ts";

export type CompileOptionsV2 = {
  readonly capability: CapabilityProfile | null;
  readonly endpoint?: string;
  readonly apiVersion?: string | null;
  readonly featureHeaders?: Readonly<Record<string, string>>;
  readonly acceptance?: RequestV2["acceptance"];
  readonly captureRaw?: boolean;
};

export function nativeQuestionKind(family: RequestV2["family"], kind: Question["kind"]) {
  if (kind === "binary") return family === "decisions" ? "predicate" : "noul";
  return kind === "ordinal" ? "score" : "choice";
}

function safeURL(value: unknown): value is string {
  if (typeof value !== "string" || /[\s\\]/.test(value)) return false;
  try {
    const u = new URL(value);
    return (
      u.protocol === "https:" &&
      u.port !== "0" &&
      !u.username &&
      !u.password &&
      !u.search &&
      !u.hash
    );
  } catch {
    return false;
  }
}
function headers(value: unknown): Record<string, string> | null {
  if (!isRecord(value) || !jsonV2(value)) return null;
  const rows: [string, string][] = [],
    names = new Set<string>();
  for (const [key, v] of Object.entries(value)) {
    const k = key.toLowerCase();
    if (
      !/^[a-z0-9][a-z0-9_-]*$/.test(k) ||
      /authorization|cookie|token|secret|credential|api[-_]?key|content-type|host|content-length/.test(
        k,
      ) ||
      names.has(k) ||
      typeof v !== "string" ||
      !/^[\x20-\x7e]*$/.test(v)
    )
      return null;
    names.add(k);
    rows.push([k, v]);
  }
  return Object.fromEntries(rows);
}
function profileOK(v: unknown): v is CapabilityProfile {
  if (!isRecord(v) || !jsonV2(v)) return false;
  const keys = [
    "id",
    "revision",
    "profile",
    "adapterRevision",
    "provider",
    "family",
    "model",
    "endpoint",
    "apiVersion",
    "featureHeaders",
    "support",
    "questionKinds",
    "maxQuestions",
    "maxChoiceOptions",
    "maxOrdinalLevels",
    "sources",
  ];
  return (
    keys.every((k) => Object.hasOwn(v, k)) &&
    Object.keys(v).every((k) => keys.includes(k) || k === "nativeChoiceConfidence") &&
    (v["nativeChoiceConfidence"] === undefined ||
      typeof v["nativeChoiceConfidence"] === "boolean") &&
    ["id", "revision", "provider", "model"].every(
      (k) => typeof v[k] === "string" && v[k].length > 0,
    ) &&
    v["profile"] === CapabilityProfileVersion.Poc1 &&
    v["adapterRevision"] === RequestAdapterRevision.Request1 &&
    oneOfV2(v["family"], ["systemone", "decisions"]) &&
    safeURL(v["endpoint"]) &&
    (v["apiVersion"] === null ||
      (typeof v["apiVersion"] === "string" && v["apiVersion"].length > 0)) &&
    headers(v["featureHeaders"]) !== null &&
    oneOfV2(v["support"], ["supported", "unsupported", "unknown"]) &&
    Array.isArray(v["questionKinds"]) &&
    v["questionKinds"].every((q) => oneOfV2(q, ["binary", "choice", "ordinal"])) &&
    new Set(v["questionKinds"]).size === v["questionKinds"].length &&
    ["maxQuestions", "maxChoiceOptions", "maxOrdinalLevels"].every(
      (k) => v[k] === null || (countV2(v[k]) && v[k] > 0),
    ) &&
    Array.isArray(v["sources"]) &&
    v["sources"].length > 0 &&
    v["sources"].every(safeURL)
  );
}

// Containers start at one; count all values plus object key strings conservatively.
function stateSize(state: unknown): {
  depth: number;
  values: number;
  bytes: number;
} {
  let depth = 0,
    values = 0;
  const visit = (v: unknown, parent: number): void => {
    values++;
    if (Array.isArray(v)) {
      depth = Math.max(depth, parent + 1);
      v.forEach((x) => visit(x, parent + 1));
    } else if (isRecord(v)) {
      depth = Math.max(depth, parent + 1);
      for (const x of Object.values(v)) {
        values++;
        visit(x, parent + 1);
      }
    }
  };
  visit(state, 0);
  return {
    depth,
    values,
    bytes: new TextEncoder().encode(JSON.stringify(state)).length,
  };
}

function geminiChoiceId(id: string): boolean {
  return (
    [...id].length <= 128 &&
    !id.startsWith(" ") &&
    !id.endsWith(" ") &&
    [...id].every((c) => c === " " || !/[\p{Cc}\p{White_Space}]/u.test(c))
  );
}

// Foundry examples use both image:name and bracketed keys such as [photo].
function hasFoundryImageReference(value: unknown): boolean {
  if (typeof value === "string")
    return /(?:^|[^A-Za-z0-9_])image:\S|\[[A-Za-z0-9_.-]+\]/.test(value);
  if (Array.isArray(value)) return value.some(hasFoundryImageReference);
  return isRecord(value) && Object.values(value).some(hasFoundryImageReference);
}

function hasFoundryQuestionImageReference(question: Question): boolean {
  if (hasFoundryImageReference(question.instructions)) return true;
  if (question.kind === "binary") {
    return (
      hasFoundryImageReference(question.criteria?.yes) ||
      hasFoundryImageReference(question.criteria?.no)
    );
  }
  const options = question.kind === "choice" ? question.options : question.levels;
  return options.some((option) => hasFoundryImageReference(option.description));
}

export function compileRequestV2<I>(
  definition: DefinitionV2<I>,
  tierId: string,
  input: unknown,
  opts: CompileOptionsV2,
): CompileResultV2 {
  const fail = (type: ErrorV2["type"], message: string, path = "capability"): CompileResultV2 =>
    deepFreeze({
      ok: false,
      compiled: null,
      error: {
        type,
        message,
        issues: [{ path, message }],
      },
    });
  let def: DefinitionV2<I>;
  try {
    def = defineDecisionV2(definition);
  } catch {
    return fail("invalid_definition", "invalid ordered definition", "definition");
  }
  const tier = def.tiers.find((t) => t.id === tierId);
  if (tier === undefined)
    return fail("invalid_definition", "selected tier is not in the definition", "tier");
  const qpath = `questions.${def.questions[0]!.id}`;
  const p = opts?.capability;
  if (!profileOK(p))
    return fail("invalid_definition", "missing or invalid scoped capability profile", qpath);
  const profile = structuredClone(p);
  const acceptance = opts.acceptance === undefined ? "strict" : opts.acceptance;
  const captureRaw = opts.captureRaw === undefined ? false : opts.captureRaw;
  const d = Object.hasOwn(DESCRIPTORS, tier.provider) ? DESCRIPTORS[tier.provider] : undefined;
  const models = d?.models;
  const row =
    models === undefined
      ? undefined
      : Object.hasOwn(models, `${tier.model}@${tier.version}`)
        ? models[`${tier.model}@${tier.version}`]
        : Object.hasOwn(models, tier.model)
          ? models[tier.model]
          : undefined;
  const model = row?.wire ?? tier.model;
  const endpoint = opts.endpoint ?? d?.url.replace("{model}", model);
  const actualHeaders = headers(opts.featureHeaders ?? {}),
    expectedHeaders = headers(profile.featureHeaders)!;
  if (
    !safeURL(endpoint) ||
    endpoint.includes("{") ||
    !actualHeaders ||
    profile.provider !== tier.provider ||
    profile.family !== tier.camp ||
    (d !== undefined && d.camp !== tier.camp) ||
    profile.model !== model ||
    profile.endpoint !== endpoint ||
    profile.apiVersion !== (opts.apiVersion ?? null) ||
    canonicalize(actualHeaders) !== canonicalize(expectedHeaders)
  ) {
    return fail(
      "invalid_definition",
      "capability scope does not match target/model/version/feature headers",
      qpath,
    );
  }
  if (profile.support !== "supported")
    return fail("invalid_definition", "scoped capability is unsupported or unknown", qpath);
  if (profile.maxQuestions === null || def.questions.length > profile.maxQuestions)
    return fail("invalid_definition", "question count exceeds known scoped capability", qpath);
  const gemini = isGeminiDecisionsScope(tier.provider, model, endpoint, profile.apiVersion);
  const cloudflare = isCloudflareClefScope(tier.provider, model, endpoint, profile.apiVersion);
  const microsoft = isMicrosoftDecisionsScope(tier.provider, endpoint, profile.apiVersion);
  if (cloudflare && def.questions.length > 64)
    return fail("invalid_definition", "Cloudflare Clef Flash accepts at most 64 questions", qpath);
  for (const q of def.questions) {
    const kind = q.kind === "binary" ? "noul" : q.kind === "ordinal" ? "score" : "choice";
    const path = `questions.${q.id}`;
    if (microsoft && hasFoundryQuestionImageReference(q)) {
      return fail(
        "invalid_definition",
        "Microsoft Foundry text scope cannot reference image assets",
        path,
      );
    }
    if (cloudflare && (q.id.length > 100 || /[^A-Za-z0-9_.-]/.test(q.id) || !q.instructions)) {
      return fail(
        "invalid_definition",
        "Cloudflare Clef Flash requires a valid question ID and nonempty instructions",
        path,
      );
    }
    if (gemini && !/^[A-Za-z0-9_-]{1,64}$/.test(q.id))
      return fail(
        "invalid_definition",
        "Gemini Decisions question ID must contain 1 to 64 ASCII letters, digits, underscores or hyphens",
        path,
      );
    if (gemini && q.kind === "choice" && q.options.some((o) => !geminiChoiceId(o.id)))
      return fail("invalid_definition", "invalid Gemini Decisions choice option ID", path);
    if (gemini && q.kind === "ordinal" && q.levels.some((o) => !o.description))
      return fail(
        "invalid_definition",
        "Gemini Decisions levels require nonempty descriptions",
        path,
      );
    if (!profile.questionKinds.includes(q.kind) || !tier.questionTypes.includes(kind))
      return fail("invalid_definition", "question kind unsupported in selected scope", path);
    if (q.kind !== "binary") {
      const bound = q.kind === "choice" ? profile.maxChoiceOptions : profile.maxOrdinalLevels;
      if (bound === null || (q.kind === "choice" ? q.options : q.levels).length > bound)
        return fail("invalid_definition", "option count exceeds known scoped capability", path);
    }
  }
  let state: unknown;
  try {
    const parsed = def.input.parse(input);
    if (!parsed.ok) return fail("invalid_input", "input schema rejected the value", "input");
    state = def.prepare === undefined ? parsed.value : def.prepare(parsed.value);
  } catch {
    return fail("invalid_input", "input schema or preparation failed", "input");
  }
  const candidate = {
    family: tier.camp,
    model,
    state,
    questions: def.questions,
    acceptance,
    captureRaw,
  };
  const issue = requestIssueV2(candidate);
  if (issue !== null) return fail(issue.type, issue.message, "request");
  const request = structuredClone(candidate) as RequestV2;
  const field = def.imageField;
  const binding = nativeImageBinding(tier.provider, model);
  const remaining = { ...request.state };
  let format: "png" | "jpeg" = "png";
  let image = "";
  let data = "";
  if (field !== undefined) {
    if (!binding)
      return fail("invalid_definition", "target has no supported image binding", "imageField");
    if (binding === "asset" && actualHeaders[jevImageHeader] !== "true")
      return fail(
        "invalid_definition",
        "image binding requires the reviewed feature header to be true",
        "featureHeaders",
      );
    const value = Object.hasOwn(remaining, field) ? remaining[field] : null;
    if (
      typeof value !== "string" ||
      !(value.startsWith("data:image/png;base64,") || value.startsWith("data:image/jpeg;base64,"))
    )
      return fail("invalid_input", "expected a base64 PNG or JPEG data URL", field);
    image = value;
    format = value.startsWith("data:image/png;") ? "png" : "jpeg";
    data = image.slice(image.indexOf(",") + 1);
    const bytes = Buffer.from(data, "base64");
    const signature = format === "png" ? "89504e470d0a1a0a" : "ffd8ff";
    if (
      bytes.toString("base64") !== data ||
      bytes.subarray(0, signature.length / 2).toString("hex") !== signature
    )
      return fail(
        "invalid_input",
        "invalid image encoding or signature for the declared format",
        field,
      );
    delete remaining[field];
  }
  if (microsoft && hasFoundryImageReference(request.state)) {
    return fail(
      "invalid_input",
      "Microsoft Foundry text scope cannot reference image assets",
      "state",
    );
  }
  if (request.family === "decisions") {
    const size = stateSize(remaining);
    if (size.depth > 32 || size.values > 10_000 || size.bytes > 262_144)
      return fail(
        "invalid_input",
        "input_json exceeds depth/value/compact UTF-8 byte bounds",
        "state",
      );
    if (
      request.questions.some(
        (q) =>
          [...q.instructions].length > 1_048_576 ||
          [...q.id].length > 1_048_576 ||
          (q.kind !== "binary" &&
            (q.kind === "choice" ? q.options : q.levels).some(
              (o) => [...o.id].length > 1_048_576 || [...o.description].length > 1_048_576,
            )),
      )
    )
      return fail(
        "invalid_definition",
        "question text exceeds scoped endpoint bounds",
        "questions",
      );
  }
  const path = microsoft
    ? MICROSOFT_DECISIONS_PATH
    : cloudflare
      ? new URL(endpoint).pathname
      : gemini
        ? "/v1beta/decisions"
        : request.family === "systemone"
          ? "/v1/systemone"
          : "/v1/decisions";
  const body =
    request.family === "systemone"
      ? {
          model,
          state: request.state,
          questions: Object.fromEntries(
            request.questions.map((q) => [
              q.id,
              {
                type: nativeQuestionKind("systemone", q.kind),
                instructions: q.instructions,
                ...(q.kind === "binary"
                  ? q.criteria === null
                    ? {}
                    : { criteria: { true: q.criteria.yes, false: q.criteria.no } }
                  : {
                      criteria:
                        q.kind === "choice"
                          ? Object.fromEntries(q.options.map((o) => [o.id, o.description]))
                          : q.levels.map((o) => o.description),
                    }),
              },
            ]),
          ),
        }
      : {
          model,
          input: [
            {
              type: "message",
              role: "user",
              content: [{ type: "input_json", data: request.state }],
            },
          ],
          questions: request.questions.map((q) => ({
            name: q.id,
            type: nativeQuestionKind("decisions", q.kind),
            instructions: q.instructions,
            ...(q.kind === "binary"
              ? {}
              : q.kind === "choice"
                ? { choices: q.options.map((o) => ({ value: o.id, description: o.description })) }
                : { levels: q.levels.map((o) => ({ label: o.id, description: o.description })) }),
          })),
        };
  let wireBody: unknown = gemini
    ? {
        model,
        input: canonicalize(request.state),
        questions: body.questions,
      }
    : body;
  if (field !== undefined) {
    if (binding === "asset") {
      const id = "c742bb58-79fb-42bb-8195-e5d55f97b458";
      wireBody = {
        ...body,
        state: { ...remaining, [field]: id },
        assets: {
          [id]: {
            type: "image",
            format,
            data_base64: data,
          },
        },
      };
    } else if (binding === "images") {
      wireBody = {
        ...body,
        state: remaining,
        images: [image],
      };
    } else {
      wireBody = {
        ...body,
        input: [
          {
            type: "message",
            role: "user",
            content: [
              { type: "input_text", text: canonicalize(remaining) },
              { type: "input_image", image_url: image },
            ],
          },
        ],
      };
    }
  }
  return deepFreeze({
    ok: true,
    error: null,
    compiled: {
      request,
      wire: {
        tierId: tier.id,
        camp: tier.camp,
        path,
        url: endpoint,
        headers: actualHeaders,
        body: wireBody,
      },
      apiVersion: profile.apiVersion,
      capability: {
        id: profile.id,
        revision: profile.revision,
        digest: sha256(canonicalize(profile)),
      },
    },
  });
}
