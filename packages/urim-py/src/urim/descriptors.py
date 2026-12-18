"""D: provider descriptors. Pure data, one row per vendor, mirrored from urim-ts src/descriptors.ts, whose values
come from public vendor docs (checked 2026-10-28 EDT). Camp is chosen by BODY vocabulary, never
by URL path. Unknowns are None and tagged TODO(vendor-fact); None means "use the conservative generic behaviour".
A cross-port test checks this table against the TS one field by field.
"""

from __future__ import annotations

import re
from collections.abc import Mapping
from dataclasses import dataclass, field, replace
from enum import StrEnum
from typing import Literal

from .errors import ErrorType
from .question import Question
from .types import Camp, Tier


class Provider(StrEnum):
    """Built-in identities. Support comes from a scoped capability profile."""

    TYPESAFE = "typesafe"
    OPENAI = "openai"
    LIQUID_AI = "liquid"
    GOOGLE = "google"
    AWS = "aws"
    CLOUDFLARE = "cloudflare"
    FASTINO = "fastino"
    PERPLEXITY = "perplexity"


ORDERED_HTTP_PROVIDERS = (
    Provider.TYPESAFE.value,
    Provider.OPENAI.value,
    Provider.LIQUID_AI.value,
    Provider.PERPLEXITY.value,
)

# Exact D1 selectors reviewed for the System One images array.
_LIQUID_IMAGE_MODELS = ("d1.2", "d1.3", "d1.3-ultra")

_JEV_PINS = ("jev-1.14.0", "jev-1.13.0", "jev-1.16.0")

# Direct requests echo the exact selector, including the optional prefix.
# https://docs.perplexity.ai/docs/decisions/guardian#models (2026-12-18)
_GUARDIAN_MODELS = (
    "guardian-1-decider",
    "guardian-decider-latest",
    "perplexity/guardian-1-decider",
    "perplexity/guardian-decider-latest",
)


def is_guardian_model(provider: str, model: str) -> bool:
    return provider == Provider.PERPLEXITY and model in _GUARDIAN_MODELS


_CATALOG: dict[str, tuple[str, ...]] = {
    Provider.TYPESAFE: ("jev-latest", "jev-preview", *_JEV_PINS),
    Provider.OPENAI: ("gpt-6-luna",),
    Provider.LIQUID_AI: _LIQUID_IMAGE_MODELS,
    Provider.PERPLEXITY: (
        "pplx-decider-v1.3",
        "pplx-decider-flash-v1.3",
        "pplx-decider-latest",
        "pplx-decider-flash-latest",
        "perplexity/pplx-decider-latest",
        "perplexity/pplx-decider-flash-latest",
        "pplx-decider-v1.2",
        "pplx-decider-v1-27b",
        "pplx-decider-v1.1-27b",
        *_GUARDIAN_MODELS,
    ),
}


def decision_models(provider: str) -> tuple[str, ...]:
    """Reviewed direct selectors in this package. Each operation still needs a scoped routing target."""
    return _CATALOG.get(provider, ())


def inactive_model_reason(provider: str, model: str) -> str | None:
    """Only explicit lifecycle decisions block a caller pin. Never substitute a model."""
    name = model.strip().lower()
    if provider.strip().lower() == "microsoft" or re.match(r"^(?:microsoft/|microsoft-decision(?:-|$))", name):
        return "This provider or model is outside the supported scope."
    if provider == Provider.LIQUID_AI:
        if name in ("d1", "d1.1"):
            return f"Liquid {name} is deprecated. Review d1.2."
        if name == "d1-ultra":
            return "Liquid d1-ultra is deprecated. Review d1.3-ultra."
        if name == "d1.2-ultra":
            return "Liquid d1.2-ultra is on hold pending lifecycle confirmation."
    if provider == Provider.PERPLEXITY and name.removeprefix("perplexity/") == "pplx-decider-flash-v1.2":
        return (
            "Perplexity pplx-decider-flash-v1.2 is deprecated. "
            "Review pplx-decider-flash-v1.3 or pplx-decider-flash-latest."
        )
    return None


FASTINO_GLIDE_MODEL = "fastino/GLiDE"
FASTINO_GLIDE_ENDPOINT = "https://api.fastino.ai/v1/systemone"


def is_fastino_glide_scope(
    model: str,
    url: str,
    api_version: str | None,
    headers: Mapping[str, str],
    questions: tuple[Question, ...],
) -> bool:
    return (
        model == FASTINO_GLIDE_MODEL
        and url == FASTINO_GLIDE_ENDPOINT
        and api_version is None
        and not headers
        and len(questions) == 1
        and questions[0].kind == "choice"
    )


GEMINI_DECISIONS_ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/decisions"
GEMINI_DECISIONS_MODEL = "gemini-decision-1"
GEMINI_DECISIONS_API_VERSION = "v1beta"


def is_gemini_decisions_scope(provider: str, model: str, url: str, version: str | None) -> bool:
    return (
        provider == Provider.GOOGLE
        and model == GEMINI_DECISIONS_MODEL
        and url == GEMINI_DECISIONS_ENDPOINT
        and version == GEMINI_DECISIONS_API_VERSION
    )


CLOUDFLARE_CLEF_FLASH_MODEL = "clef-flash"
_CLOUDFLARE_ACCOUNT_PREFIX = "https://api.cloudflare.com/client/v4/accounts/"


def cloudflare_clef_endpoint(account_id: str) -> str | None:
    if not isinstance(account_id, str) or re.fullmatch(r"[a-f0-9]{32}", account_id) is None:
        return None
    return f"{_CLOUDFLARE_ACCOUNT_PREFIX}{account_id}/ai/run/@cf/cloudflare/{CLOUDFLARE_CLEF_FLASH_MODEL}"


def is_cloudflare_clef_scope(provider: str, model: str, url: str, version: str | None) -> bool:
    start = len(_CLOUDFLARE_ACCOUNT_PREFIX)
    return (
        provider == Provider.CLOUDFLARE
        and model == CLOUDFLARE_CLEF_FLASH_MODEL
        and version == "v4"
        and cloudflare_clef_endpoint(url[start : start + 32]) == url
    )


@dataclass(frozen=True)
class AuthSpec:
    header: str
    scheme: Literal["Bearer"] | None
    env: str  # the NAME of the variable; its value is read at send time only


@dataclass(frozen=True)
class ModelSpec:
    wire: str
    answered_as: tuple[str, ...]


@dataclass(frozen=True)
class CodeRule:
    status: int
    codes: Mapping[str, ErrorType]


@dataclass(frozen=True)
class ErrorMap:
    by_status: Mapping[int, ErrorType]
    by_code: tuple[CodeRule, ...] = ()
    retry_headers: tuple[str, ...] = ("retry-after",)


@dataclass(frozen=True)
class Descriptor:
    provider: str
    camp: Camp
    url: str
    auth: tuple[AuthSpec, ...]
    errors: ErrorMap
    model_naming: Literal["registry", "deployment"] = "registry"
    models: Mapping[str, ModelSpec] = field(default_factory=dict)
    served_model_header: str | None = None
    request_id_header: str | None = None
    sources: tuple[str, ...] = ()
    #: Set only for a provider documented to send confidence 0 + empty probabilities as "unavailable" (e.g. a
    #: gateway); such answers then decode as confidence None. No shipped descriptor sets it.
    confidence_unavailable_sentinel: bool = False


_GENERIC_STATUS: dict[int, ErrorType] = {
    401: "auth",
    403: "auth",
    408: "timeout",
    429: "rate_limited",
    504: "timeout",
}
GENERIC_ERRORS = ErrorMap(by_status=_GENERIC_STATUS)


def _bearer(env: str) -> AuthSpec:
    return AuthSpec("authorization", "Bearer", env)


def _m(wire: str, *answered: str) -> ModelSpec:
    return ModelSpec(wire, answered)


_QUOTA: dict[str, ErrorType] = {
    c: "quota_exceeded"
    for c in (
        "credit_balance_exhausted",
        "organization_spend_limit_exceeded",
        "project_spend_limit_exceeded",
        "organization_usage_limit_exceeded",
    )
}

DESCRIPTORS: Mapping[str, Descriptor] = {
    "google": Descriptor(
        "google",
        "systemone",
        GEMINI_DECISIONS_ENDPOINT,
        (AuthSpec("x-goog-api-key", None, "GOOGLE_API_KEY"),),
        ErrorMap({**_GENERIC_STATUS, 413: "limit_exceeded"}),
        sources=(
            "https://aistudio.google.com/api-reference/decisions/create-decision",
            "https://aistudio.google.com/docs/api-key",
        ),
    ),
    "typesafe": Descriptor(
        "typesafe",
        "systemone",
        "https://api.typesafe.ai/v1/systemone",
        (_bearer("TYPESAFE_API_KEY"),),
        ErrorMap({**_GENERIC_STATUS, 529: "provider_unavailable"}),  # S3
        models={
            "jev@1.14.0": _m("jev-1.14.0", "jev-1.14.0"),
            "jev@1.13.0": _m("jev-1.13.0", "jev-1.13.0"),
            "jev-latest": _m("jev-latest", "jev-1.14.0"),
            "jev-preview": _m("jev-preview", "jev-1.14.0"),
        },
        request_id_header=None,  # TODO(vendor-fact): header name unknown; SDK exposes result.request_id (S6)
        sources=(
            "https://docs.typesafe.ai/api/system-one",
            "https://docs.typesafe.ai/models",
            "https://docs.typesafe.ai/api/errors.md",
        ),
    ),
    "openai": Descriptor(
        "openai",
        "decisions",
        "https://api.openai.com/v1/decisions",
        (_bearer("OPENAI_API_KEY"),),
        ErrorMap({**_GENERIC_STATUS, 503: "provider_unavailable"}, (CodeRule(429, _QUOTA),)),  # O4
        models={"gpt-6-luna": _m("gpt-6-luna", "gpt-6-luna")},
        request_id_header="x-request-id",  # O1, O5
        sources=(
            "https://developers.openai.com/api/reference/typescript/resources/decisions/methods/create/index.md",
            "https://developers.openai.com/api/docs/guides/error-codes.md",
            "https://developers.openai.com/api/reference/overview.md",
        ),
    ),
    "cloudflare": Descriptor(
        "cloudflare",
        "systemone",
        "https://api.cloudflare.com/client/v4/accounts/{account_id}/ai/run/@cf/cloudflare/{model}",
        (_bearer("CLOUDFLARE_AUTH_TOKEN"),),
        GENERIC_ERRORS,  # TODO(vendor-fact): REST envelope, errors, request id
        models={"clef": _m("clef", "clef"), "clef-flash": _m("clef-flash", "clef-flash")},
        sources=("https://developers.cloudflare.com/workers-ai/models/clef/",),
    ),
    "liquid": Descriptor(
        "liquid",
        "systemone",
        "https://api.liquid.ai/decisions/v1/systemone",
        (_bearer("LIQUID_API_KEY"),),
        GENERIC_ERRORS,
        sources=("https://docs.liquid.ai/lfm/models/d1",),
    ),  # TODO(vendor-fact)
    "perplexity": Descriptor(
        "perplexity",
        "systemone",
        "https://api.perplexity.ai/v1/decisions",
        (_bearer("PERPLEXITY_API_KEY"),),
        GENERIC_ERRORS,  # P1: branch on status, not code
        models={
            # Perplexity documents alias echoes. Keep v1.2 replies covered by the legacy alias checks.
            "pplx-decider-latest": _m(
                "pplx-decider-latest", "pplx-decider-latest", "pplx-decider-v1.3", "pplx-decider-v1.2"
            ),
            "pplx-decider-flash-latest": _m(
                "pplx-decider-flash-latest",
                "pplx-decider-flash-latest",
                "pplx-decider-flash-v1.3",
                "pplx-decider-flash-v1.2",
            ),
        },
        request_id_header="x-request-id",
        sources=("https://docs.perplexity.ai/api-reference/decisions-post",),
    ),
    "aws": Descriptor(
        "aws",
        "systemone",
        "https://runtime.sagemaker.{region}.amazonaws.com/endpoints/{endpoint}/invocations",
        (),
        GENERIC_ERRORS,
        model_naming="deployment",
        request_id_header="x-amzn-requestid",
        sources=("https://docs.aws.amazon.com/sagemaker/latest/APIReference/API_runtime_InvokeEndpoint.html",),
    ),
    "fastino": Descriptor(
        "fastino",
        "systemone",
        FASTINO_GLIDE_ENDPOINT,
        (AuthSpec("x-api-key", None, "FASTINO_API_KEY"), _bearer("FASTINO_API_KEY")),
        ErrorMap(
            {
                **_GENERIC_STATUS,
                402: "quota_exceeded",
                425: "provider_unavailable",
            },
            (),
            ("retry-after", "x-should-retry"),
        ),  # F1
        models={"GLiDE": _m(FASTINO_GLIDE_MODEL, "glide", FASTINO_GLIDE_MODEL)},  # F2
        served_model_header="x-fastino-served-model",  # TODO(vendor-fact): request id
        sources=("https://docs.fastino.ai/openapi.json", "https://docs.fastino.ai/inference/systemone.md"),
    ),
    "inception": Descriptor(
        "inception",
        "systemone",
        "https://api.inceptionlabs.ai/v1/decisions",
        (_bearer("INCEPTION_API_KEY"),),
        GENERIC_ERRORS,
        sources=("https://docs.inceptionlabs.ai/capabilities/decisions.md",),
    ),  # TODO(vendor-fact)
}


def descriptor_for(tier: Tier) -> Descriptor:
    d = DESCRIPTORS.get(tier.provider)
    return d if d is not None else Descriptor(tier.provider, tier.camp, "", (), GENERIC_ERRORS)


def model_spec_for(d: Descriptor, tier: Tier) -> ModelSpec:
    return explicit_model_spec(d, tier) or ModelSpec(tier.model, (tier.model,))


def explicit_model_spec(d: Descriptor, tier: Tier) -> ModelSpec | None:
    # Preserve the hashed transport descriptor and historical preview replies.
    # https://docs.typesafe.ai/models (2026-12-18)
    if d is DESCRIPTORS[Provider.TYPESAFE]:
        if tier.model == "jev-preview":
            return _m(tier.model, "jev-1.16.0", "jev-1.14.0")
        wire = f"jev-{tier.version}" if tier.model == "jev" else tier.model
        if wire in _JEV_PINS:
            return _m(wire, wire)
    if d is DESCRIPTORS[Provider.PERPLEXITY] and is_guardian_model(tier.provider, tier.model):
        return _m(tier.model, tier.model)
    return d.models.get(f"{tier.model}@{tier.version}") or d.models.get(tier.model)


def header(headers: Mapping[str, str], name: str) -> str | None:
    """Case-insensitive header read."""
    return next((v for k, v in headers.items() if k.lower() == name), None)


__all__ = [
    "DESCRIPTORS",
    "GENERIC_ERRORS",
    "AuthSpec",
    "CodeRule",
    "Descriptor",
    "ErrorMap",
    "ModelSpec",
    "decision_models",
    "descriptor_for",
    "header",
    "model_spec_for",
    "replace",
]


JEV_IMAGE_HEADER = "typesafe-danger-zone-images"


def native_image_binding(provider: str, model: str) -> str | None:
    if is_guardian_model(provider, model):
        return "image_url"
    if provider == Provider.LIQUID_AI and model in _LIQUID_IMAGE_MODELS:
        return "images"
    return {
        (Provider.TYPESAFE, "jev-preview"): "asset",
        (Provider.TYPESAFE, "jev-1.14.0"): "asset",
        (Provider.TYPESAFE, "jev-1.16.0"): "asset",
        ("openai", "gpt-6-luna"): "content",
    }.get((provider, model))
