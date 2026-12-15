"""Pure compilation using explicit scoped configuration, never dispatch/access attestation."""

from __future__ import annotations

import base64
import binascii
import re
import unicodedata
from collections.abc import Mapping
from dataclasses import fields
from typing import Any, Literal
from urllib.parse import urlsplit

from .boundary import from_json, json_name, to_json
from .canonical import canonicalize, sha256
from .decision_definition import ResolvedDefinition, define_resolved_decision
from .decision_types import (
    CapabilityProfile,
    CapabilityRef,
    CompiledRequest,
    CompiledWire,
    CompileFailure,
    CompileResult,
    CompileSuccess,
    DecisionError,
    DecisionErrorType,
    DecisionRequest,
)
from .descriptors import (
    DESCRIPTORS,
    JEV_IMAGE_HEADER,
    MICROSOFT_DECISIONS_PATH,
    Provider,
    is_cloudflare_clef_scope,
    is_fastino_glide_scope,
    is_gemini_decisions_scope,
    is_microsoft_decisions_scope,
    native_image_binding,
)
from .errors import Issue
from .freeze import deep_freeze
from .jsonfmt import stringify
from .question import Question
from .request_validation import decision_request_issue
from .types import Camp
from .validation import is_count, is_json_value
from .vocabulary import CapabilityProfileVersion, RequestAdapterRevision


def native_question_kind(
    family: Camp, kind: Literal["binary", "ordinal", "choice"]
) -> Literal["predicate", "noul", "score", "choice"]:
    if kind == "binary":
        return "predicate" if family == "decisions" else "noul"
    return "score" if kind == "ordinal" else "choice"


def _safe_url(v: Any) -> bool:
    if not isinstance(v, str) or re.search(r"[\s\\]", v):
        return False
    try:
        u = urlsplit(v)
        return (
            u.scheme == "https"
            and bool(u.hostname)
            and u.port != 0
            and u.username is None
            and u.password is None
            and not u.query
            and not u.fragment
        )
    except ValueError:
        return False


def feature_headers_map(v: Any) -> dict[str, str] | None:
    if not isinstance(v, dict) or not is_json_value(v):
        return None
    out: dict[str, str] = {}
    for key, value in v.items():
        k = key.lower()
        if (
            not re.fullmatch(r"[a-z0-9][a-z0-9_-]*", k)
            or re.search(
                r"authorization|cookie|token|secret|credential|api[-_]?key|content-type|host|content-length", k
            )
            or k in out
            or not isinstance(value, str)
            or not re.fullmatch(r"[\x20-\x7e]*", value)
        ):
            return None
        out[k] = value
    return out


def valid_capability(v: Any) -> bool:
    if not isinstance(v, dict) or not is_json_value(v):
        return False
    keys = {json_name(f.name) for f in fields(CapabilityProfile)}

    def get(name: str) -> Any:
        return v.get(json_name(name))

    kinds = get("question_kinds")
    sources = v.get("sources")
    return (
        keys - {json_name("native_choice_confidence")} <= set(v) <= keys
        and all(isinstance(v.get(k), str) and v[k] for k in ("id", "revision", "provider", "model"))
        and v.get("profile") == CapabilityProfileVersion.POC_1.value
        and get("adapter_revision") == RequestAdapterRevision.REQUEST_1.value
        and v.get("family") in ("systemone", "decisions")
        and _safe_url(v.get("endpoint"))
        and (get("api_version") is None or (isinstance(get("api_version"), str) and bool(get("api_version"))))
        and feature_headers_map(get("feature_headers")) is not None
        and (json_name("native_choice_confidence") not in v or type(get("native_choice_confidence")) is bool)
        and v.get("support") in ("supported", "unsupported", "unknown")
        and isinstance(kinds, list)
        and all(q in ("binary", "choice", "ordinal") for q in kinds)
        and len(set(kinds)) == len(kinds)
        and all(
            get(k) is None or (is_count(get(k)) and get(k) > 0)
            for k in ("max_questions", "max_choice_options", "max_ordinal_levels")
        )
        and isinstance(sources, list)
        and len(sources) > 0
        and all(_safe_url(s) for s in sources)
    )


def _state_size(state: Any) -> tuple[int, int, int]:
    depth = values = 0

    def visit(v: Any, parent: int) -> None:
        nonlocal depth, values
        values += 1
        if isinstance(v, list):
            depth = max(depth, parent + 1)
            for x in v:
                visit(x, parent + 1)
        elif isinstance(v, dict):
            depth = max(depth, parent + 1)
            for x in v.values():
                values += 1  # conservative key-string count as well as every JSON value
                visit(x, parent + 1)

    visit(state, 0)
    return depth, values, len(stringify(state).encode("utf-8"))


_FOUNDRY_IMAGE_REFERENCE = re.compile(r"(?:^|[^A-Za-z0-9_])image:\S|\[[A-Za-z0-9_.-]+\]")


def _has_foundry_image_reference(value: Any) -> bool:
    # Foundry examples use both image:name and bracketed keys such as [photo].
    if isinstance(value, str):
        return _FOUNDRY_IMAGE_REFERENCE.search(value) is not None
    if isinstance(value, (list, tuple)):
        return any(_has_foundry_image_reference(item) for item in value)
    return isinstance(value, Mapping) and any(_has_foundry_image_reference(item) for item in value.values())


def _has_foundry_question_image_reference(question: Question) -> bool:
    if _has_foundry_image_reference(question.instructions):
        return True
    if question.kind == "binary":
        criteria = question.criteria
        return criteria is not None and (
            _has_foundry_image_reference(criteria.yes) or _has_foundry_image_reference(criteria.no)
        )
    options = question.options if question.kind == "choice" else question.levels
    return any(_has_foundry_image_reference(option.description) for option in options)


def _failure(type: DecisionErrorType, message: str, path: str = "capability") -> CompileFailure:
    return CompileFailure(False, None, DecisionError(type, message, issues=(Issue(path, message),)))


def compile_request(
    definition: ResolvedDefinition,
    tier_id: str,
    input: Any,
    *,
    capability: CapabilityProfile | None,
    endpoint: str | None = None,
    api_version: str | None = None,
    feature_headers: Mapping[str, str] | None = None,
    acceptance: Literal["strict", "partial"] = "strict",
    capture_raw: bool = False,
) -> CompileResult:
    try:
        d = define_resolved_decision(
            contract=definition.contract,
            tiers=definition.tiers,
            input=definition.input,
            questions=definition.questions,
            prepare=definition.prepare,
            image_field=definition.image_field,
        )
    except Exception:
        return _failure("invalid_definition", "invalid ordered definition", "definition")

    return _compile_captured_request(
        d,
        tier_id,
        input,
        prepared=False,
        capability=capability,
        endpoint=endpoint,
        api_version=api_version,
        feature_headers=feature_headers,
        acceptance=acceptance,
        capture_raw=capture_raw,
    )


def _compile_captured_request(
    d: ResolvedDefinition,
    tier_id: str,
    input: Any,
    *,
    prepared: bool,
    capability: CapabilityProfile | None,
    endpoint: str | None = None,
    api_version: str | None = None,
    feature_headers: Mapping[str, str] | None = None,
    acceptance: Literal["strict", "partial"] = "strict",
    capture_raw: bool = False,
) -> CompileResult:
    """The execution engine prepares one state for all tiers of a captured definition."""
    t = next((t for t in d.tiers if t.id == tier_id), None)
    if t is None:
        return _failure("invalid_definition", "selected tier is not in the definition", "tier")
    qpath = f"questions.{d.questions[0].id}"
    try:
        raw = to_json(capability)
        if not valid_capability(raw):
            return _failure("invalid_definition", "missing or invalid scoped capability profile", qpath)
        p = from_json(CapabilityProfile, raw)
        actual_headers = feature_headers_map(to_json(feature_headers if feature_headers is not None else {}))
        expected_headers = feature_headers_map(to_json(p.feature_headers))
    except Exception:
        return _failure("invalid_definition", "missing or invalid scoped capability profile", qpath)
    desc = DESCRIPTORS.get(t.provider)
    row = None if desc is None else desc.models.get(f"{t.model}@{t.version}", desc.models.get(t.model))
    model = t.model if row is None else row.wire
    target = endpoint if endpoint is not None else None if desc is None else desc.url.replace("{model}", model)
    if (
        not _safe_url(target)
        or "{" in str(target)
        or actual_headers is None
        or p.provider != t.provider
        or p.family != t.camp
        or (desc is not None and desc.camp != t.camp)
        or p.model != model
        or p.endpoint != target
        or p.api_version != api_version
        or actual_headers != expected_headers
    ):
        return _failure(
            "invalid_definition", "capability scope does not match target/model/version/feature headers", qpath
        )
    if p.support != "supported":
        return _failure("invalid_definition", "scoped capability is unsupported or unknown", qpath)
    if p.max_questions is None or len(d.questions) > p.max_questions:
        return _failure("invalid_definition", "question count exceeds known scoped capability", qpath)
    if t.provider == Provider.FASTINO and not is_fastino_glide_scope(
        model, str(target), p.api_version, actual_headers, d.questions
    ):
        return _failure("invalid_definition", "Hosted Fastino GLiDE requires one scoped Choice question", qpath)
    gemini = is_gemini_decisions_scope(t.provider, model, str(target), p.api_version)
    cloudflare = is_cloudflare_clef_scope(t.provider, model, str(target), p.api_version)
    microsoft = is_microsoft_decisions_scope(t.provider, str(target), p.api_version)
    if cloudflare and len(d.questions) > 64:
        return _failure("invalid_definition", "Cloudflare Clef Flash accepts at most 64 questions", qpath)
    for q in d.questions:
        kind = "noul" if q.kind == "binary" else "score" if q.kind == "ordinal" else "choice"
        path = f"questions.{q.id}"
        if microsoft and _has_foundry_question_image_reference(q):
            return _failure("invalid_definition", "Microsoft Foundry text scope cannot reference image assets", path)
        if cloudflare and (re.fullmatch(r"[A-Za-z0-9_.-]{1,100}", q.id) is None or not q.instructions):
            return _failure(
                "invalid_definition",
                "Cloudflare Clef Flash requires a valid question ID and nonempty instructions",
                path,
            )
        if gemini:
            if re.fullmatch(r"[A-Za-z0-9_-]{1,64}", q.id) is None:
                return _failure(
                    "invalid_definition",
                    "Gemini Decisions question ID must contain 1 to 64 ASCII letters, digits, underscores or hyphens",
                    path,
                )
            if q.kind == "choice" and any(
                len(o.id) > 128
                or o.id.startswith(" ")
                or o.id.endswith(" ")
                or any(c != " " and (c.isspace() or unicodedata.category(c) == "Cc") for c in o.id)
                for o in q.options
            ):
                return _failure("invalid_definition", "invalid Gemini Decisions choice option ID", path)
            if q.kind == "ordinal" and any(not o.description for o in q.levels):
                return _failure("invalid_definition", "Gemini Decisions levels require nonempty descriptions", path)
        if q.kind not in p.question_kinds or kind not in t.question_types:
            return _failure("invalid_definition", "question kind unsupported in selected scope", path)
        if q.kind != "binary":
            bound = p.max_choice_options if q.kind == "choice" else p.max_ordinal_levels
            options = q.options if q.kind == "choice" else q.levels
            if bound is None or len(options) > bound:
                return _failure("invalid_definition", "option count exceeds known scoped capability", path)
    try:
        state = input
        if not prepared:
            parsed = d.input.parse(input)
            if not parsed.ok:
                return _failure("invalid_input", "input schema rejected the value", "input")
            state = parsed.value if d.prepare is None else d.prepare(parsed.value)
        if not isinstance(state, Mapping):
            return _failure("invalid_input", "prepared state must be a JSON object", "state")
        candidate = to_json(DecisionRequest(t.camp, model, state, d.questions, acceptance, capture_raw))
    except Exception:
        return _failure("invalid_input", "input schema or preparation failed", "input")
    issue = decision_request_issue(candidate)
    if issue is not None:
        return _failure(issue.type, issue.message, "request")
    request = from_json(DecisionRequest, candidate)
    field = d.image_field
    binding = native_image_binding(t.provider, model)
    remaining = dict(candidate["state"])
    if field is not None:
        if binding is None:
            return _failure("invalid_definition", "target has no supported image binding", json_name("image_field"))
        if binding == "asset" and actual_headers.get(JEV_IMAGE_HEADER) != "true":
            return _failure(
                "invalid_definition",
                "image binding requires the reviewed feature header to be true",
                json_name("feature_headers"),
            )
        image = remaining.pop(field, None)
        if not isinstance(image, str) or not image.startswith(("data:image/png;base64,", "data:image/jpeg;base64,")):
            return _failure("invalid_input", "expected a base64 PNG or JPEG data URL", field)
        image_format = "png" if image.startswith("data:image/png;") else "jpeg"
        data = image.split(",", 1)[1]
        signature = bytes.fromhex("89504e470d0a1a0a" if image_format == "png" else "ffd8ff")
        try:
            decoded = base64.b64decode(data, validate=True)
        except (ValueError, binascii.Error):
            return _failure("invalid_input", "invalid image encoding or signature for the declared format", field)
        if not decoded.startswith(signature) or base64.b64encode(decoded).decode() != data:
            return _failure("invalid_input", "invalid image encoding or signature for the declared format", field)
    if microsoft and _has_foundry_image_reference(request.state):
        return _failure("invalid_input", "Microsoft Foundry text scope cannot reference image assets", "state")
    if request.family == "decisions":
        depth, values, nbytes = _state_size(remaining)
        if depth > 32 or values > 10_000 or nbytes > 262_144:
            return _failure("invalid_input", "input_json exceeds depth/value/compact UTF-8 byte bounds", "state")
        for q in candidate["questions"]:
            opts = q.get("options", q.get("levels", []))
            if (
                len(q["instructions"]) > 1_048_576
                or len(q["id"]) > 1_048_576
                or any(len(o["id"]) > 1_048_576 or len(o["description"]) > 1_048_576 for o in opts)
            ):
                return _failure("invalid_definition", "question text exceeds scoped endpoint bounds", "questions")
    qs = candidate["questions"]
    if request.family == "systemone":
        body_questions = {}
        for q in qs:
            item = {
                "type": native_question_kind("systemone", q["kind"]),
                "instructions": q["instructions"],
            }
            if q["kind"] == "binary":
                if q["criteria"] is not None:
                    item["criteria"] = {"true": q["criteria"]["yes"], "false": q["criteria"]["no"]}
            elif q["kind"] == "choice":
                item["criteria"] = {o["id"]: o["description"] for o in q["options"]}
            else:
                item["criteria"] = [o["description"] for o in q["levels"]]
            body_questions[q["id"]] = item
        body = (
            {
                "model": model,
                "input": canonicalize(candidate["state"]),
                "questions": body_questions,
            }
            if gemini
            else {
                "model": model,
                "state": candidate["state"],
                "questions": body_questions,
            }
        )
        if microsoft:
            path = MICROSOFT_DECISIONS_PATH
        elif cloudflare:
            path = urlsplit(str(target)).path
        else:
            path = "/v1beta/decisions" if gemini else "/v1/systemone"
    else:
        body_questions_array = []
        for q in qs:
            item = {
                "name": q["id"],
                "type": native_question_kind("decisions", q["kind"]),
                "instructions": q["instructions"],
            }
            if q["kind"] == "choice":
                item["choices"] = [{"value": o["id"], "description": o["description"]} for o in q["options"]]
            elif q["kind"] == "ordinal":
                item["levels"] = [{"label": o["id"], "description": o["description"]} for o in q["levels"]]
            body_questions_array.append(item)
        body = {
            "model": model,
            "input": [
                {
                    "type": "message",
                    "role": "user",
                    "content": [{"type": "input_json", "data": candidate["state"]}],
                }
            ],
            "questions": body_questions_array,
        }
        path = "/v1/decisions"
    if field is not None:
        if binding == "asset":
            asset_id = "c742bb58-79fb-42bb-8195-e5d55f97b458"
            body.update(
                state={**remaining, field: asset_id},
                assets={
                    asset_id: {
                        "type": "image",
                        "format": image_format,
                        "data_base64": data,
                    }
                },
            )
        elif binding == "images":
            body.update(state=remaining, images=[image])
        else:
            body["input"] = [
                {
                    "type": "message",
                    "role": "user",
                    "content": [
                        {"type": "input_text", "text": canonicalize(remaining)},
                        {"type": "input_image", "image_url": image},
                    ],
                }
            ]
    wire = CompiledWire(t.id, t.camp, path, deep_freeze(body), str(target), deep_freeze(actual_headers))
    return CompileSuccess(
        True,
        CompiledRequest(request, wire, CapabilityRef(p.id, p.revision, sha256(canonicalize(raw))), p.api_version),
        None,
    )
