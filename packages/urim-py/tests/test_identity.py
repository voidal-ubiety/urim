import json
from dataclasses import replace

import pytest
from conftest import JEV, SHARED, TRIAGE, load
from test_execution import run

import urim
from urim import BinaryQuestion
from urim.boundary import to_json
from urim.decision_types import CapabilityProfile
from urim.descriptors import DESCRIPTORS
from urim.fit import run_fit
from urim.testing import fake_provider
from urim.types import ContractRef, Lock, LockTier, WireReply

legacy = replace(TRIAGE, tiers=(JEV,), thresholds={})


def test_policy_client_exports():
    assert callable(getattr(urim, "emit_execution", None))
    assert callable(getattr(urim, "create_execution_lock", None))


def test_wrong_descriptor_pin():
    lock = Lock(
        contract=ContractRef(legacy.contract, urim.emit(legacy).hash),
        cuts={},
        tiers=(LockTier(JEV.id, "sha256:deliberately-wrong"),),
    )
    with pytest.raises(urim.UrimError) as e:
        urim.create_client(
            mode="prod",
            decisions=[legacy],
            locks=[lock],
            adapters=[fake_provider({})],
        )
    assert e.value.type == "lock_violation"


@run
async def test_fit_known_pin():
    r = await run_fit(
        d=legacy,
        cases=[],
        adapters=[fake_provider({})],
        repeat=1,
        yes=True,
        now=lambda: 0,
    )
    assert r.status == "ok"
    assert r.lock.tiers[0].descriptor_hash is not None


def fixture():
    d = urim.define_resolved_decision(
        contract="identity@1.0.0",
        tiers=[JEV],
        input=urim.json_schema_adapter({"type": "object"}, lambda v: []),
        questions=[
            BinaryQuestion(
                id="10",
                instructions="First?",
                criteria=None,
            ),
            BinaryQuestion(
                id="2",
                instructions="Second?",
                criteria=None,
            ),
        ],
    )
    cap = CapabilityProfile(
        "synthetic",
        "1",
        "urim/poc-1",
        "urim/request-1",
        JEV.provider,
        JEV.camp,
        "jev-1.14.0",
        "https://example.invalid/v1/systemone",
        None,
        {},
        "supported",
        ("binary",),
        10,
        10,
        10,
        ("https://example.invalid/synthetic",),
    )
    p = urim.RoutingPolicy(
        (urim.RoutingTarget(JEV.id, cap, endpoint=cap.endpoint),), on=("timeout", "provider_unavailable")
    )

    class Adapter:
        provider = "*"
        credential_env = None
        revision = "synthetic-1"

        def __init__(self):
            self.calls = []

        async def send_compiled(self, c, io):
            self.calls.append(c)
            return WireReply(
                200,
                {},
                {
                    "model": c.request.model,
                    "usage": {"input_tokens": 1, "output_tokens": 1},
                    "answers": {"10": {"type": "noul", "noul": 0.9}, "2": {"type": "noul", "noul": 0.8}},
                },
                0,
            )

    return d, p, Adapter()


def prod(d, p, a, **extra):
    deps = {
        "adapters": [a],
        "hook_ids": urim.HookIds(input="fixture/input-1"),
        **extra,
    }
    lock = urim.create_execution_lock(urim.create_policy_client(**deps).emit(d, p))
    return urim.create_policy_client(
        **deps,
        mode="prod",
        registrations=[urim.PolicyBoundRegistration(d, p, lock)],
    )


def test_descriptive_lock_apis_preserve_versioned_parsing_and_identity_validation():
    d, p, adapter = fixture()
    emitted = urim.create_policy_client(adapters=[adapter], hook_ids=urim.HookIds(input="fixture/input-1")).emit(d, p)
    archive = load(SHARED / "identity.vectors.json")
    raw = json.loads(archive["lock"])
    parsed = urim.parse_execution_lock(raw)
    assert parsed.ok
    lock: urim.ExecutionLock = parsed.value
    assert (
        urim.ExecutionLock.__name__,
        type(lock).__name__,
        urim.parse_execution_lock.__name__,
        urim.validate_execution_lock.__name__,
    ) == ("ExecutionLock", "ExecutionLock", "parse_execution_lock", "validate_execution_lock")
    assert type(lock) is urim.ExecutionLock
    assert urim.serialize_execution_lock(lock) == archive["lock"]
    assert lock.contract.hash == emitted.hash
    urim.validate_execution_lock(lock, emitted)

    changed = urim.create_policy_client(adapters=[adapter], hook_ids=urim.HookIds(input="fixture/input-2")).emit(d, p)
    with pytest.raises(urim.UrimError) as error:
        urim.validate_execution_lock(lock, changed)
    assert error.value.type == "lock_violation"
    assert not urim.parse_lock(raw).ok
    for invalid in ({**raw, "lock": 1}, {**raw, "contract": {**raw["contract"], "hash": "sha256:" + "0" * 64}}):
        assert not urim.parse_execution_lock(invalid).ok
        assert not urim.parse_execution_lock(invalid).ok
    assert not adapter.calls


def test_portable_fixture():
    d, p, a = fixture()
    c = urim.create_policy_client(adapters=[a], hook_ids=urim.HookIds(input="fixture/input-1"))
    e = c.emit(d, p)
    expected = load(SHARED / "identity.vectors.json")
    assert e.json == expected["json"]
    assert e.hash == expected["hash"]
    assert urim.serialize_execution_lock(urim.create_execution_lock(e)) == expected["lock"]
    assert c.emit(replace(d, questions=tuple(reversed(d.questions))), p).hash != e.hash
    assert not a.calls


def test_old_response_transport_declarations_require_regeneration():
    from fake_systemone import FAKE_SYSTEMONE

    from urim.adapters import http_adapter

    d, p, a = fixture()
    deps = dict(adapters=[http_adapter(FAKE_SYSTEMONE)], hook_ids=urim.HookIds(input="fixture/input-1"))
    emitted = urim.create_policy_client(**deps).emit(d, p)
    base = to_json(urim.create_execution_lock(emitted))
    for kind in ("response", "transport"):
        value = json.loads(json.dumps(base))
        if kind == "response":
            value["execution"]["behaviors"]["response"] = "urim/response-1"
        else:
            adapter = value["execution"]["pins"][0]["adapter"]
            adapter["revision"] = adapter["revision"].replace("urim/http-3/", "urim/http-2/")
        value["contract"]["hash"] = urim.sha256(urim.canonicalize(value["execution"]))
        parsed = urim.parse_execution_lock(value)
        if parsed.ok:
            with pytest.raises(urim.UrimError) as error:
                urim.create_policy_client(
                    **deps,
                    mode="prod",
                    registrations=[urim.PolicyBoundRegistration(d, p, parsed.value)],
                )
            assert error.value.type == "lock_violation"
        else:
            assert kind == "response"
    assert not a.calls


VERSION_CASES = load(SHARED.parent / "contracts" / "poc-1" / "lock-versions.json")["cases"]


@pytest.mark.parametrize("case", VERSION_CASES, ids=lambda c: c["id"])
@pytest.mark.parametrize("location", ["outer", "inner", "both"])
def test_portable_numeric_versions(case, location):
    d, p, a = fixture()
    emitted = urim.create_policy_client(adapters=[a], hook_ids=urim.HookIds(input="fixture/input-1")).emit(d, p)
    expected = urim.serialize_execution_lock(urim.create_execution_lock(emitted))
    value, version = json.loads(expected), json.loads(case["jsonLiteral"])
    if location != "inner":
        value["lock"] = version
    if location != "outer":
        value["execution"]["urimContract"] = version
    # Isolate version validation from self-hash corruption for unsupported inner versions.
    value["contract"]["hash"] = urim.sha256(urim.canonicalize(value["execution"]))
    if case.get("corruptHash"):
        value["contract"]["hash"] = "sha256:" + "0" * 64
    parsed = urim.parse_execution_lock(value)
    assert parsed.ok == case["accepted"]
    if parsed.ok:
        assert parsed.value.contract.hash == emitted.hash
        assert urim.serialize_execution_lock(parsed.value) == expected
        urim.validate_execution_lock(parsed.value, emitted)
    else:
        with pytest.raises(urim.UrimError) as e:
            urim.validate_execution_lock(value, emitted)
        assert e.value.type == "lock_violation"


def test_pure_and_unbound():
    d, p, a = fixture()

    class Input:
        def parse(self, v):
            raise AssertionError("parse must not run")

        def to_json_schema(self):
            return {"type": "object"}

    def prepare(v):
        raise AssertionError("prepare must not run")

    a.revision = None
    e = urim.create_policy_client(adapters=[a]).emit(replace(d, input=Input(), prepare=prepare), p)
    assert e.limitations == ("unbound callback: input", "unbound callback: prepare", f"unbound adapter: {JEV.id}")
    with pytest.raises(urim.UrimError, match="unbound"):
        urim.create_execution_lock(e)
    assert not a.calls


@run
async def test_registered_and_stale():
    d, p, a = fixture()
    c = prod(d, p, a)
    r = await c.decide(d, {}, p)
    assert r.ok and r.envelope.model_identity.resolved is None
    for definition, policy in [(replace(d), p), (d, replace(p, capture_raw=True))]:
        r = await c.decide(definition, {}, policy)
        assert not r.ok and r.error.type == "lock_violation"
    a.revision = "changed"
    r = await c.decide(d, {}, p)
    assert not r.ok and r.error.type == "lock_violation"
    assert len(a.calls) == 1


@run
async def test_stale_after_send():
    for kind in ("adapter", "descriptor"):
        d, p, a = fixture()
        old = DESCRIPTORS[JEV.provider]
        send = a.send_compiled

        async def changed(c, io, send=send, kind=kind, a=a, old=old):
            import asyncio

            r = await send(c, io)
            await asyncio.sleep(0)
            if kind == "adapter":
                a.revision = "changed"
            else:
                DESCRIPTORS[JEV.provider] = replace(old, sources=("https://example.invalid/changed",))
            return r

        a.send_compiled = changed
        try:
            r = await prod(d, p, a).decide(d, {}, p)
            assert not r.ok and r.error.type == "lock_violation" and r.envelope is None
            assert r.attempts[0].timing.dispatch_started and len(a.calls) == 1
        finally:
            DESCRIPTORS[JEV.provider] = old


@run
async def test_deadline_narrows():
    d, p, a = fixture()
    c = prod(d, p, a, deadline_ms=1000)
    for deadline in (None, 2000):
        r = await c.decide(d, {}, p, deadline_ms=deadline)
        assert not r.ok and r.error.type == "lock_violation"
    assert not a.calls
    assert (await c.decide(d, {}, p, deadline_ms=500)).ok


def test_corrupt_unknown_versions_and_hooks():
    d, p, a = fixture()
    c = urim.create_policy_client(adapters=[a], hook_ids=urim.HookIds(input="fixture/input-1"))
    emitted = c.emit(d, p)
    lock = urim.create_execution_lock(emitted)

    def change_version(v):
        v["execution"]["urimContract"] = 3

    def change_behavior(v):
        v["execution"]["behaviors"]["cost"] = "unknown"

    def remove_input(v):
        v["execution"]["bindings"]["hooks"]["input"] = None

    def extra(v):
        v["execution"]["extra"] = "unknown"

    for change in (change_version, change_behavior, remove_input, extra):
        v = to_json(lock)
        change(v)
        v["contract"]["hash"] = urim.sha256(urim.canonicalize(v["execution"]))
        assert not urim.parse_execution_lock(v).ok
    for version in (1, True, 3, "2"):
        v = to_json(lock)
        v["lock"] = version
        assert not urim.parse_execution_lock(v).ok
    with pytest.raises(urim.UrimError):
        urim.create_policy_client(
            adapters=[a],
            hook_ids=urim.HookIds(input="other"),
            mode="prod",
            registrations=[urim.PolicyBoundRegistration(d, p, lock)],
        )


def test_closure_limit():
    d, p, a = fixture()
    state = {"value": 1}
    d = replace(d, prepare=lambda v: {"input": v, "state": state["value"]})
    c = urim.create_policy_client(
        adapters=[a], hook_ids=urim.HookIds(input="fixture/input-1", prepare="fixture/prep-1")
    )
    first = c.emit(d, p)
    state["value"] = 2
    assert c.emit(d, p).hash == first.hash


@run
async def test_factory_fit_changed_and_legacy():
    old = DESCRIPTORS[JEV.provider]

    def now():
        DESCRIPTORS[JEV.provider] = replace(old, sources=("https://example.invalid/changed",))
        return 0

    try:
        with pytest.raises(urim.UrimError) as e:
            await run_fit(
                d=legacy,
                cases=[],
                adapters=[fake_provider({})],
                repeat=1,
                yes=True,
                now=now,
            )
        assert e.value.type == "lock_violation"
    finally:
        DESCRIPTORS[JEV.provider] = old
    from urim.types import ABSENT

    for tiers in (ABSENT, (LockTier(JEV.id, None),)):
        lock = Lock(
            contract=ContractRef(legacy.contract, urim.emit(legacy).hash),
            cuts={},
            tiers=tiers,
        )
        assert urim.parse_lock(to_json(lock)).ok
        urim.create_client(
            mode="prod",
            decisions=[legacy],
            locks=[lock],
            adapters=[fake_provider({})],
        )


@run
async def test_factory_pin_after_send():
    old = DESCRIPTORS[JEV.provider]
    pin = load(SHARED / "identity.vectors.json")
    import json

    pin = json.loads(pin["json"])["pins"][0]["descriptorHash"]
    lock = Lock(
        contract=ContractRef(legacy.contract, urim.emit(legacy).hash),
        cuts={},
        tiers=(LockTier(JEV.id, pin),),
    )

    class Adapter:
        provider = "*"
        credential_env = None

        async def send(self, req, io):
            DESCRIPTORS[JEV.provider] = replace(old, sources=("https://example.invalid/changed",))
            return WireReply(200, {}, {}, 0)

    try:
        r = await urim.create_client(
            mode="prod",
            decisions=[legacy],
            locks=[lock],
            adapters=[Adapter()],
        ).decide(legacy, {"report": "x"})
        assert not r.ok and r.error.type == "lock_violation" and len(r.attempts) == 1
    finally:
        DESCRIPTORS[JEV.provider] = old


def test_policy_identity_changes():
    d, p, a = fixture()
    c = urim.create_policy_client(adapters=[a], hook_ids=urim.HookIds(input="fixture/input-1"))
    first = c.emit(d, p)
    t = p.targets[0]
    for changed in (
        replace(p, on=("timeout",)),
        replace(p, cost=urim.CostPolicy("total_estimated_exposure", 1, "USD")),
        replace(p, targets=(replace(t, timeout_ms=100),)),
        replace(p, targets=(replace(t, quality=(urim.MetricCutoff("10", "binary_margin_v1", 0.5),)),)),
        replace(p, targets=(replace(t, capability=replace(t.capability, revision="2")),)),
    ):
        emitted = c.emit(d, changed)
        assert emitted.hash != first.hash
        with pytest.raises(urim.UrimError):
            urim.validate_execution_lock(urim.create_execution_lock(first), emitted)


def test_unknown_registry_names():
    d, p, a = fixture()
    tier = urim.tier(
        provider="constructor",
        model="synthetic",
        version="1",
        camp="systemone",
        question_types=["noul"],
    )
    d = replace(d, tiers=(tier,))
    p = replace(
        p,
        targets=(
            replace(
                p.targets[0],
                tier_id=tier.id,
                capability=replace(p.targets[0].capability, provider=tier.provider, model=tier.model),
            ),
        ),
    )
    e = urim.create_policy_client(adapters=[a], hook_ids=urim.HookIds(input="fixture/input-1")).emit(d, p)
    assert e.limitations == (f"unbound descriptor: {tier.id}",)
    with pytest.raises(urim.UrimError):
        urim.create_execution_lock(e)


@run
async def test_shipped_adapter_registration_and_rotation():
    import json

    import httpx
    from fake_systemone import FAKE_ENV, FAKE_SYSTEMONE

    from urim.adapters import http_adapter

    d, p, _ = fixture()
    observed = {
        "calls": 0,
        "parses": 0,
        "prepares": 0,
        "settled": 0,
    }

    class Input:
        def parse(self, v):
            observed["parses"] += 1
            from urim.types import ParseOk

            return ParseOk(v)

        def to_json_schema(self):
            return {"type": "object"}

    def prepare(v):
        observed["prepares"] += 1
        return v

    def settled(v):
        observed["settled"] += 1

    d = replace(d, input=Input(), prepare=prepare)
    env = {FAKE_ENV: "synthetic-credential-1"}

    def handler(req):
        expected = "synthetic-credential-1" if observed["calls"] == 0 else "synthetic-credential-2"
        observed["calls"] += 1
        matches = req.headers["authorization"] == f"Bearer {expected}"
        assert matches, "unexpected outbound authorization"
        body = json.loads(req.content)
        assert body["state"] == {}
        return httpx.Response(
            200,
            json={
                "model": body["model"],
                "usage": {"input_tokens": 1, "output_tokens": 1},
                "answers": {"10": {"type": "noul", "noul": 0.9}, "2": {"type": "noul", "noul": 0.8}},
            },
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
        deps = dict(
            adapters=[http_adapter(FAKE_SYSTEMONE)],
            env=env,
            http=http,
            on_settled=settled,
            hook_ids=urim.HookIds(
                input="fixture/input-1",
                prepare="fixture/prep-1",
                transport="fixture/transport-1",
                on_settled="fixture/settled-1",
            ),
        )
        emitted = urim.create_policy_client(**deps).emit(d, p)
        lock = urim.create_execution_lock(emitted)
        assert not any(observed.values()) and "synthetic-credential" not in emitted.json
        registrations = [urim.PolicyBoundRegistration(d, p, lock)]
        before = urim.create_policy_client(
            **deps,
            mode="prod",
            registrations=registrations,
        )
        env[FAKE_ENV] = "synthetic-credential-2"
        after = urim.create_policy_client(
            **deps,
            mode="prod",
            registrations=registrations,
        )
        for client in (before, after):
            assert (await client.decide(d, {}, p)).ok
            await client.flush()
            assert client.emit(d, p).hash == emitted.hash
        assert observed == {
            "calls": 2,
            "parses": 2,
            "prepares": 2,
            "settled": 2,
        }


@run
async def test_pin_change_before_entry():
    d, p, a = fixture()
    calls = 0

    def now():
        nonlocal calls
        calls += 1
        if calls == 2:
            a.revision = "changed"
        return 0

    client = prod(d, p, a, now=now, hook_ids=urim.HookIds(input="fixture/input-1", clock="fixture/clock-1"))
    r = await client.decide(d, {}, p)
    assert not r.ok and r.error.type == "lock_violation" and not a.calls
    assert not r.attempts[0].timing.dispatch_started


def test_reject_fallback_map_even_with_matching_execution_hash():
    raw = json.loads(load(SHARED / "identity.vectors.json")["lock"])
    raw["execution"]["policy"]["on"] = {"provider_unavailable": False}
    raw["contract"]["hash"] = urim.sha256(urim.canonicalize(raw["execution"]))
    assert not urim.parse_execution_lock(raw).ok
