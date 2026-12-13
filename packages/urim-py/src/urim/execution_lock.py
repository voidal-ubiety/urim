"""Versioned public execution identity. IDs are declarations, not semantic attestations."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any, NoReturn

from .boundary import from_json, json_name, to_json
from .canonical import canonicalize, sha256
from .decision_definition import DefinitionV2, define_decision_v2
from .envelope_reader import json_v2
from .errors import Issue, UrimError
from .freeze import deep_freeze
from .jsonfmt import pretty_canonical
from .lock import descriptor_hash_for
from .request import compile_request_v2
from .routing import RoutingPolicy, _valid_policy
from .types import ParseFail, ParseOk, _Absent


def _data(**values: Any) -> dict[str, Any]:
    return {json_name(k): to_json(v) for k, v in values.items()}


BEHAVIORS_V2 = deep_freeze(
    _data(
        hash="urim/canonical-json-1",
        request="urim/request-1",
        response="urim/response-2",
        metric="binary_margin_v1/provider_unspecified",
        quality="urim/quality-1",
        routing="urim/routing-1",
        cost="urim/cost-1",
        deadline="urim/deadline-1",
    )
)
_HOOKS = ("input", "prepare", "on_settled", "on_hook_error", "clock", "transport")


@dataclass(frozen=True)
class HookIds:
    input: str | None = None
    prepare: str | None = None
    on_settled: str | None = None
    on_hook_error: str | None = None
    clock: str | None = None
    transport: str | None = None


@dataclass(frozen=True)
class AdapterRevisionV2:
    provider: str
    revision: str | None = None


@dataclass(frozen=True)
class RuntimeBindingsV2:
    adapters: tuple[AdapterRevisionV2, ...]
    hook_ids: HookIds = HookIds()
    hooks: tuple[str, ...] = ()
    deadline_ms: float | None = None


@dataclass(frozen=True)
class EmittedV2:
    document: Mapping[str, Any]
    json: str
    hash: str
    limitations: tuple[str, ...]


@dataclass(frozen=True)
class LockContractV2:
    id: str
    hash: str


@dataclass(frozen=True)
class ExecutionLock:
    lock: int
    contract: LockContractV2
    execution: Mapping[str, Any]


@dataclass(frozen=True)
class _Identity:
    schema: Any

    def parse(self, value: Any) -> ParseOk:
        return ParseOk(value)

    def to_json_schema(self) -> Any:
        return self.schema


@dataclass(frozen=True)
class CapturedExecutionV2:
    d: DefinitionV2
    policy: RoutingPolicy
    schema: Any
    emitted: EmittedV2


def _bad(message: str) -> NoReturn:
    raise UrimError("lock_violation", message)


def _pins(d: DefinitionV2, adapters: Sequence[AdapterRevisionV2]) -> list[Any]:
    result = []
    for tier in d.tiers:
        a = next((a for a in adapters if a.provider == tier.provider), None) or next(
            (a for a in adapters if a.provider == "*"), None
        )
        result.append(
            _data(
                tier_id=tier.id,
                descriptor_hash=descriptor_hash_for(tier),
                adapter=_data(provider=None if a is None else a.provider, revision=None if a is None else a.revision),
            )
        )
    return result


def capture_execution_v2(
    definition: DefinitionV2, policy: RoutingPolicy, bindings: RuntimeBindingsV2
) -> CapturedExecutionV2:
    d = define_decision_v2(
        contract=definition.contract,
        tiers=definition.tiers,
        input=definition.input,
        questions=definition.questions,
        prepare=definition.prepare,
        image_field=definition.image_field,
    )
    if not _valid_policy(d, policy):
        raise UrimError("invalid_definition", "invalid explicit V2 routing or metric policy")
    policy = from_json(RoutingPolicy, to_json(policy))
    bindings = from_json(RuntimeBindingsV2, to_json(bindings))
    if (
        not json_v2(to_json(bindings))
        or any(
            not isinstance(a.provider, str)
            or not a.provider
            or (a.revision is not None and (not isinstance(a.revision, str) or not a.revision))
            for a in bindings.adapters
        )
        or len(set(bindings.hooks)) != len(bindings.hooks)
        or any(k not in _HOOKS[2:] for k in bindings.hooks)
        or (
            bindings.deadline_ms is not None
            and (type(bindings.deadline_ms) not in (int, float) or bindings.deadline_ms <= 0)
        )
    ):
        _bad("invalid execution bindings")
    required = ("input",) + (() if d.prepare is None else ("prepare",)) + bindings.hooks
    hooks: dict[str, Any] = {}
    limitations: list[str] = []
    for k in _HOOKS:
        identity = getattr(bindings.hook_ids, k)
        if identity is not None and (not isinstance(identity, str) or not identity.strip() or k not in required):
            _bad(f"invalid or unused callback identity: {k}")
        hooks[json_name(k)] = identity if k in required else None
        if k in required and identity is None:
            limitations.append(f"unbound callback: {json_name(k)}")
    schema = to_json(d.input.to_json_schema())
    if not json_v2(schema):
        raise UrimError("invalid_definition", "invalid input schema JSON")
    schema = deep_freeze(schema)
    probe = define_decision_v2(
        contract=d.contract, tiers=d.tiers, questions=d.questions, input=_Identity(schema), image_field=d.image_field
    )
    probe_state = {} if d.image_field is None else {d.image_field: "data:image/png;base64,iVBORw0KGgo="}
    pins = _pins(d, bindings.adapters)
    for tier, pin in zip(d.tiers, pins, strict=True):
        if pin[json_name("descriptor_hash")] is None:
            limitations.append(f"unbound descriptor: {tier.id}")
        if pin["adapter"]["revision"] is None:
            limitations.append(f"unbound adapter: {tier.id}")
    targets = []
    for tier in d.tiers:
        t = next(t for t in policy.targets if t.tier_id == tier.id)
        c = compile_request_v2(
            probe,
            tier.id,
            probe_state,
            capability=t.capability,
            endpoint=t.endpoint,
            api_version=t.api_version,
            feature_headers=t.feature_headers,
            acceptance=policy.acceptance,
            capture_raw=policy.capture_raw,
        )
        if not c.ok and not policy.skip_unsupported:
            raise UrimError("invalid_definition", c.error.message)
        raw = to_json(t)
        raw[json_name("timeout_ms")] = None if isinstance(t.timeout_ms, _Absent) else t.timeout_ms
        raw[json_name("feature_headers")] = {k.lower(): v for k, v in t.feature_headers.items()}
        targets.append(raw)
    p = to_json(policy)
    p["targets"] = targets
    p["on"] = sorted(policy.on)
    p["cost"] = (
        None
        if isinstance(policy.cost, _Absent)
        else {**to_json(policy.cost), "prices": None if policy.cost.prices is None else to_json(policy.cost.prices)}
    )
    document = _data(
        urim_contract=2,
        profile="urim/poc-1",
        contract=d.contract,
        input=schema,
        tiers=d.tiers,
        questions=d.questions,
        policy=p,
        behaviors=BEHAVIORS_V2,
        bindings=_data(hooks=hooks, deadline_ms=bindings.deadline_ms),
        pins=pins,
        limitations=limitations,
    )
    if d.image_field is not None:
        document.update(_data(image_field=d.image_field))
    text = canonicalize(document)
    return CapturedExecutionV2(
        d, policy, schema, EmittedV2(deep_freeze(document), text, sha256(text), tuple(limitations))
    )


def emit_v2(definition: DefinitionV2, policy: RoutingPolicy, bindings: RuntimeBindingsV2) -> EmittedV2:
    """Pure emission: schema callback only, never parse, prepare, transport or persistence."""
    return capture_execution_v2(definition, policy, bindings).emitted


def _keys(v: Any, names: tuple[str, ...]) -> bool:
    return isinstance(v, Mapping) and set(v) == {json_name(k) for k in names}


def _hash(v: Any) -> bool:
    import re

    return isinstance(v, str) and re.fullmatch(r"sha256:[a-f0-9]{64}", v) is not None


def _version_two(value: Any) -> bool:
    # Parsed JSON numbers have numeric semantics in both ports; bool is never a version.
    return type(value) in (int, float) and value == 2


def parse_execution_lock(value: Any) -> ParseOk | ParseFail:
    """Strict versioned reader; admission also compares with current registered code."""
    try:
        if not json_v2(value) or not _keys(value, ("lock", "contract", "execution")) or not _version_two(value["lock"]):
            _bad("unsupported or invalid lock format")
        c, d = value["contract"], value["execution"]
        if (
            not _keys(c, ("id", "hash"))
            or not isinstance(c["id"], str)
            or not c["id"]
            or not _hash(c["hash"])
            or not _keys(
                d,
                (
                    "urim_contract",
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
                    *(("image_field",) if json_name("image_field") in d else ()),
                ),
            )
            or not _version_two(d[json_name("urim_contract")])
            or d["profile"] != "urim/poc-1"
            or d["contract"] != c["id"]
            or sha256(canonicalize(d)) != c["hash"]
            or canonicalize(d["behaviors"]) != canonicalize(BEHAVIORS_V2)
            or d["limitations"] != []
        ):
            _bad("invalid or unsupported execution document/hash")
        b = d["bindings"]
        if (
            not _keys(b, ("hooks", "deadline_ms"))
            or not _keys(b["hooks"], _HOOKS)
            or not isinstance(b["hooks"]["input"], str)
            or not b["hooks"]["input"].strip()
            or any(v is not None and (not isinstance(v, str) or not v.strip()) for v in b["hooks"].values())
            or (
                b[json_name("deadline_ms")] is not None
                and (type(b[json_name("deadline_ms")]) not in (int, float) or b[json_name("deadline_ms")] <= 0)
            )
        ):
            _bad("invalid execution bindings")
        from .question import question_from_json
        from .types import Tier

        definition = define_decision_v2(
            contract=c["id"],
            tiers=tuple(from_json(Tier, t) for t in d["tiers"]),
            questions=tuple(question_from_json(q) for q in d["questions"]),
            input=_Identity(d["input"]),
            image_field=d.get(json_name("image_field")),
        )
        if json_name("image_field") in d and definition.image_field is None:
            _bad("invalid image field")
        if to_json(definition.tiers) != d["tiers"] or to_json(definition.questions) != d["questions"]:
            _bad("invalid normalized definition shape")
        if not isinstance(d["pins"], list) or len(d["pins"]) != len(definition.tiers):
            _bad("invalid pins")
        for t, pin in zip(definition.tiers, d["pins"], strict=True):
            if (
                not _keys(pin, ("tier_id", "descriptor_hash", "adapter"))
                or pin[json_name("tier_id")] != t.id
                or not _hash(pin[json_name("descriptor_hash")])
                or not _keys(pin["adapter"], ("provider", "revision"))
                or any(not isinstance(v, str) or not v for v in pin["adapter"].values())
            ):
                _bad("invalid execution pins")
        p = d["policy"]
        policy_keys: tuple[str, ...] = ("targets", "on", "skip_unsupported", "acceptance", "capture_raw", "cost")
        if isinstance(p, dict) and "selection" in p:
            policy_keys += ("selection",)
        if not _keys(p, policy_keys):
            _bad("invalid execution policy")
        if any(
            not _keys(
                t, ("tier_id", "capability", "endpoint", "api_version", "feature_headers", "quality", "timeout_ms")
            )
            for t in p["targets"]
        ):
            _bad("invalid normalized target")
        restored = dict(p)
        if restored["cost"] is None:
            del restored["cost"]
        restored["targets"] = [
            {k: v for k, v in t.items() if not (k in ("endpoint", json_name("timeout_ms")) and v is None)}
            for t in p["targets"]
        ]
        if not _valid_policy(definition, from_json(RoutingPolicy, restored)):
            _bad("invalid execution policy")
        return ParseOk(ExecutionLock(2, LockContractV2(c["id"], c["hash"]), deep_freeze(d)))
    except Exception:
        return ParseFail((Issue("lock", "invalid, corrupt, unbound or unsupported V2 lock"),))


def create_execution_lock(emitted: EmittedV2) -> ExecutionLock:
    if (
        emitted.limitations
        or emitted.document["limitations"]
        or emitted.json != canonicalize(emitted.document)
        or emitted.hash != sha256(emitted.json)
    ):
        _bad("cannot lock an unbound or corrupt execution")
    value = _data(
        lock=2,
        contract=LockContractV2(emitted.document["contract"], emitted.hash),
        execution=emitted.document,
    )
    result = parse_execution_lock(value)
    if not result.ok:
        _bad("cannot lock invalid execution")
    lock: ExecutionLock = result.value
    return lock


def validate_execution_lock(lock: ExecutionLock, emitted: EmittedV2) -> None:
    result = parse_execution_lock(to_json(lock))
    if (
        not result.ok
        or emitted.limitations
        or result.value.contract.hash != emitted.hash
        or canonicalize(result.value.execution) != emitted.json
    ):
        _bad("lock does not match current execution identity")


def serialize_execution_lock(lock: ExecutionLock) -> str:
    result = parse_execution_lock(to_json(lock))
    if not result.ok:
        _bad("refusing to serialize invalid V2 lock")
    return pretty_canonical(to_json(result.value))


def pins_current_v2(d: DefinitionV2, emitted: EmittedV2, adapters: Sequence[AdapterRevisionV2]) -> bool:
    return canonicalize(_pins(d, adapters)) == canonicalize(emitted.document["pins"])
