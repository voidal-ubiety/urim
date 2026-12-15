import asyncio
from dataclasses import replace

import pytest
from test_execution import run, setup

import urim
from urim.boundary import parse_price_table, to_json
from urim.types import WireReply


def cost(d, mode="total_estimated_exposure", limit=0.1):
    prices = parse_price_table(
        {
            "id": "synthetic-prices",
            "asOf": "2026-11-15",
            "url": "https://example.invalid/prices",
            "entries": {t.id: {"perCall": 0.06, "currency": "USD"} for t in d.tiers},
        }
    )
    return urim.CostPolicy(mode, limit, "USD", prices)


@run
async def test_total_reservation():
    d, p, a = setup()
    p = replace(p, cost=cost(d), on=(*p.on, "budget"))
    r = await urim.create_policy_client(adapters=[a]).decide(d, {}, p)
    assert len(a.calls) == 1 and r.error.type == "budget"
    assert [a.outcome for a in r.attempts] == ["acceptance_failed", "skipped_budget"]
    assert r.attempts[0].cost.reserved_after == r.attempts[1].cost.reserved_after == "0.06"


@run
async def test_attempt_allocation():
    d, p, a = setup()
    p = replace(p, targets=(replace(p.targets[0], timeout_ms=5), p.targets[1]), on=("timeout",))

    async def send(c, io):
        a.calls.append(c)
        if len(a.calls) == 1:
            await asyncio.Event().wait()
        return WireReply(
            200,
            {},
            {
                "model": c.request.model,
                "usage": {"input_tokens": 1, "output_tokens": 0},
                "answers": [
                    {
                        "name": "flag",
                        "type": "predicate",
                        "probability": 0.9,
                    }
                ],
            },
            0,
        )

    a.send_compiled = send
    r = await urim.create_policy_client(adapters=[a], now=lambda: 0).decide(d, {}, p, deadline_ms=100)
    assert r.ok and len(a.calls) == 2
    assert r.attempts[0].timing.timeout_scope == "attempt"


def with_cost(d, p, mode="total_estimated_exposure", limit=0.1):
    return replace(p, cost=cost(d, mode, limit), on=(*p.on, "budget", "timeout"))


def prices(p, patches):
    entries = dict(p.cost.prices.entries)
    for t, patch in patches.items():
        if patch is None:
            entries.pop(t, None)
        else:
            entries[t] = replace(entries[t], **patch)
    return replace(p, cost=replace(p.cost, prices=replace(p.cost.prices, entries=entries)))


@run
async def test_per_attempt():
    d, p, a = setup()
    p = with_cost(d, p, "per_attempt_estimate")
    r = await urim.create_policy_client(adapters=[a]).decide(d, {}, p)
    assert r.ok and len(a.calls) == 2 and r.attempts[1].cost.reserved_after == "0.12"
    assert r.attempts[1].cost.billing == "unknown" and urim.read_decision_envelope(to_json(r.envelope))[0]


@run
async def test_exact_decimal_equality():
    d, p, a = setup()
    p = with_cost(d, p, limit=0.3)
    p = prices(p, {d.tiers[0].id: {"per_call": 0.1}, d.tiers[1].id: {"per_call": 0.2}})
    r = await urim.create_policy_client(adapters=[a]).decide(d, {}, p)
    assert r.ok and r.attempts[1].cost.reserved_after == "0.3"


@run
async def test_zero_is_known():
    d, p, a = setup()
    p = with_cost(d, p, limit=0)
    p = prices(p, {t.id: {"per_call": 0} for t in d.tiers})
    r = await urim.create_policy_client(adapters=[a]).decide(d, {}, p)
    assert r.ok and r.attempts[1].cost.reserved_after == "0" and r.attempts[1].cost.unknown_after == 0


@pytest.mark.parametrize("reason", ["missing_price", "currency_mismatch", "unknown_input_price"])
@run
async def test_unknown(reason):
    from urim.types import ABSENT

    d, p, a = setup()
    p = with_cost(d, p)
    patch = (
        None
        if reason == "missing_price"
        else {"currency": "EUR"}
        if reason == "currency_mismatch"
        else {
            "per_call": ABSENT,
            "per_m_input_tokens": None,
            "per_m_output_tokens": 10,
        }
    )
    p = prices(p, {d.tiers[0].id: patch})
    r = await urim.create_policy_client(adapters=[a]).decide(d, {}, p)
    assert r.ok and len(a.calls) == 2
    assert r.attempts[0].cost.estimate is None and r.attempts[0].cost.reason == reason
    assert r.attempts[1].cost.unknown_before == 1 and r.attempts[1].cost.reserved_after == "0.06"


@run
async def test_explain_matches():
    d, p, a = setup()
    p = with_cost(d, p)
    c = urim.create_policy_client(adapters=[a])
    plan = c.explain(d, {}, p)
    assert plan.ok and not a.calls and [s.action for s in plan.steps] == ["call", "skip_budget"]
    r = await c.decide(d, {}, p)
    assert [s.cost for s in plan.steps] == [a.cost for a in r.attempts]


def contextual_budget(primary_cost, second_reason):
    definition, policy, _ = setup()
    third = urim.tier(
        provider="fixture-budget",
        model="mock",
        version="1",
        camp="systemone",
        question_types=["noul"],
    )
    definition = replace(definition, tiers=(*definition.tiers, third))
    a, b = (replace(t, quality=()) for t in policy.targets)
    c = replace(a, tier_id=third.id, capability=replace(a.capability, provider=third.provider, model=third.model))
    cost_policy = cost(definition)
    entries = dict(cost_policy.prices.entries)
    entries[a.tier_id] = replace(entries[a.tier_id], per_call=primary_cost)
    cost_policy = replace(cost_policy, prices=replace(cost_policy.prices, entries=entries))
    routing = urim.RoutingPolicy(
        targets=(a, b, c),
        cost=cost_policy,
        selection=urim.RoutingSelection(
            rules=(),
            otherwise=a.tier_id,
            on_failure=(
                urim.RoutingFallback(reason=urim.FailureReason.PROVIDER_UNAVAILABLE, tier_id=b.tier_id),
                urim.RoutingFallback(reason=second_reason, tier_id=c.tier_id),
            ),
        ),
    )

    class Adapter:
        provider = "*"
        credential_env = None

        def __init__(self, failure):
            self.failure = failure
            self.sends = []

        async def send_compiled(self, compiled, io):
            tier_id = compiled.wire.tier_id
            self.sends.append(tier_id)
            if tier_id == a.tier_id:
                if self.failure == "timeout":
                    raise urim.UrimError("timeout", "synthetic timeout")
                return WireReply(529, {}, {}, 0)
            request = compiled.request
            answers = (
                {"flag": {"type": "noul", "noul": 0.9}}
                if request.family == "systemone"
                else [
                    {
                        "name": "flag",
                        "type": "predicate",
                        "probability": 0.9,
                    }
                ]
            )
            return WireReply(
                200,
                {},
                {
                    "model": request.model,
                    "answers": answers,
                    "usage": {"input_tokens": 1, "output_tokens": 0},
                },
                0,
            )

    return definition, routing, Adapter


@run
async def test_contextual_explain_follows_budget_edge():
    definition, routing, make_adapter = contextual_budget(0.2, "budget")
    adapter = make_adapter("provider_unavailable")
    client = urim.UrimClient(routing=routing, adapters=[adapter])
    plan = client.explain(definition, {})
    assert plan.ok and not adapter.sends
    assert plan.assumption == "conditional_on_attempt_failure"
    actual = await client.decide(definition, {})
    first, _, third = (tier.id for tier in definition.tiers)
    assert actual.ok and adapter.sends == [third]
    assert [(step.tier, step.action) for step in plan.steps] == [(first, "skip_budget"), (third, "call")]
    assert [step.cost for step in plan.steps] == [attempt.cost for attempt in actual.attempts]
    assert actual.attempts[1].cost.reserved_after == "0.06"


@run
async def test_contextual_explain_isolates_conditional_reservations():
    definition, routing, make_adapter = contextual_budget(0.02, "timeout")
    first, second, third = (tier.id for tier in definition.tiers)
    for reason, tier in (("provider_unavailable", second), ("timeout", third)):
        adapter = make_adapter(reason)
        client = urim.UrimClient(routing=routing, adapters=[adapter])
        plan = client.explain(definition, {})
        assert plan.ok and [step.tier for step in plan.steps] == [first]
        choice = next(branch for branch in plan.steps[0].on_failure if branch.reason == reason)
        assert [(step.tier, step.action) for step in choice.steps] == [(tier, "call")]
        actual = await client.decide(definition, {})
        assert actual.ok and adapter.sends == [first, tier]
        assert [plan.steps[0].cost, choice.steps[0].cost] == [attempt.cost for attempt in actual.attempts]
        assert choice.steps[0].cost.reserved_before == "0.02"
        assert choice.steps[0].cost.reserved_after == "0.08"


@run
async def test_budget_skip_and_stop():
    d, p, a = setup()
    p = prices(with_cost(d, p), {d.tiers[0].id: {"per_call": 0.2}})

    # Ignore the low-first fixture reply when the only actual call is the fallback.
    async def send(c, io):
        a.calls.append(c)
        return WireReply(
            200,
            {},
            {
                "model": c.request.model,
                "usage": {"input_tokens": 1, "output_tokens": 0},
                "answers": [
                    {
                        "name": "flag",
                        "type": "predicate",
                        "probability": 0.9,
                    }
                ],
            },
            0,
        )

    a.send_compiled = send
    r = await urim.create_policy_client(adapters=[a]).decide(d, {}, p)
    assert r.ok and len(a.calls) == 1 and r.envelope.fallback.reason == "budget"
    assert r.attempts[0].cost.billing == "not_dispatched"
    d, p, a = setup()
    p = prices(with_cost(d, p), {d.tiers[0].id: {"per_call": 0.2}})
    p = replace(p, on=tuple(v for v in p.on if v != "budget"))
    c = urim.create_policy_client(adapters=[a])
    r = await c.decide(d, {}, p)
    assert r.error.type == "budget" and not a.calls and c.explain(d, {}, p).steps[0].action == "stop_budget"


@run
async def test_charged_then_timeout_no_refund():
    d, p, a = setup()
    p = with_cost(d, p)
    p = replace(p, targets=(replace(p.targets[0], timeout_ms=5), p.targets[1]))
    charged = []

    async def send(c, io):
        a.calls.append(c)
        charged.append(True)
        await asyncio.Event().wait()

    a.send_compiled = send
    r = await urim.create_policy_client(adapters=[a], now=lambda: 0).decide(d, {}, p, deadline_ms=100)
    assert r.error.type == "budget" and len(charged) == 1
    assert r.attempts[0].cost.reserved_after == "0.06" and r.attempts[0].cost.billing == "unknown"


@run
async def test_precall_deadline_and_cancel():
    d, p, a = setup()
    p = with_cost(d, p)
    ticks = iter([0, 100, 100, 100, 100, 100, 100])
    r = await urim.create_policy_client(adapters=[a], now=lambda: next(ticks)).decide(d, {}, p, deadline_ms=50)
    assert r.error.type == "all_tiers_failed" and not a.calls
    assert all(a.cost.reserved_after == "0" and not a.timing.dispatch_started for a in r.attempts)
    event = asyncio.Event()
    event.set()
    r = await urim.create_policy_client(adapters=[a]).decide(d, {}, p, cancel=event)
    assert r.error.type == "cancelled" and not r.attempts


@run
async def test_total_timer_origin():
    d, p, a = setup()
    p = replace(p, targets=(replace(p.targets[0], timeout_ms=100), p.targets[1]), on=("timeout",))

    async def send(c, io):
        a.calls.append(c)
        await asyncio.Event().wait()

    a.send_compiled = send
    r = await urim.create_policy_client(adapters=[a], now=lambda: 0).decide(d, {}, p, deadline_ms=5)
    assert r.error.type == "all_tiers_failed" and len(a.calls) == 1
    assert r.attempts[0].timing.timeout_scope == "total" and r.attempts[1].timing.total_remaining_ms == 0


@pytest.mark.parametrize(
    "patch",
    [
        {"max_cost": -1},
        {"max_cost": float("nan")},
        {"max_cost": True},
        {"currency": ""},
        {"mode": ["total_estimated_exposure"]},
    ],
)
@run
async def test_invalid_cost(patch):
    d, p, a = setup()
    p = with_cost(d, p)
    p = replace(p, cost=replace(p.cost, **patch))
    r = await urim.create_policy_client(adapters=[a]).decide(d, {}, p)
    assert r.error.type == "invalid_definition" and not a.calls


@run
async def test_byte_proxy_and_native_usage_distinct():
    from urim.jsonfmt import stringify
    from urim.types import ABSENT

    d, p, a = setup()
    p = prices(with_cost(d, p, limit=1), {d.tiers[0].id: {"per_call": ABSENT, "per_m_input_tokens": 1}})
    r = await urim.create_policy_client(adapters=[a]).decide(d, {"text": "😀"}, p)
    assert r.ok
    size = len(stringify(a.calls[0].wire.body).encode())
    assert r.attempts[0].cost.input_bytes == size and r.attempts[0].cost.estimate == str(size / 1_000_000)
    assert r.attempts[0].projection.usage.input_tokens == 1


@run
async def test_source_snapshot():
    d, p, a = setup()
    p = prices(with_cost(d, p), {d.tiers[0].id: {"source": "synthetic-row"}})
    entries = dict(p.cost.prices.entries)
    p = replace(p, cost=replace(p.cost, prices=replace(p.cost.prices, entries=entries)))

    def prepare(x):
        entries[d.tiers[0].id] = replace(entries[d.tiers[0].id], per_call=0)
        return x

    r = await urim.create_policy_client(adapters=[a]).decide(replace(d, prepare=prepare), {}, p)
    assert (
        r.error.type == "budget"
        and r.attempts[0].cost.estimate == "0.06"
        and r.attempts[0].cost.price_source == "synthetic-row"
    )


@run
async def test_reader_corrupt_resource_trace():
    d, p, a = setup()
    p = with_cost(d, p, "per_attempt_estimate")
    r = await urim.create_policy_client(adapters=[a]).decide(d, {}, p)
    assert r.ok
    for key, value in [
        ("reservedAfter", "0"),
        ("unknownAfter", 1),
        ("estimate", 0.06),
        ("mode", ["per_attempt_estimate"]),
    ]:
        v = to_json(r.envelope)
        v["attempts"][0]["cost"][key] = value
        assert not urim.read_decision_envelope(v)[0]
    v = to_json(r.envelope)
    v["attempts"][1]["cost"]["reservedBefore"] = "0"
    assert not urim.read_decision_envelope(v)[0]


@run
async def test_reader_rejects_boolean_timeout_coercion():
    d, p, a = setup()
    p = replace(p, targets=(replace(p.targets[0], timeout_ms=1), p.targets[1]))
    r = await urim.create_policy_client(adapters=[a]).decide(d, {}, p)
    assert r.ok
    v = to_json(r.envelope)
    v["attempts"][0]["timing"]["effectiveTimeoutMs"] = True
    assert not urim.read_decision_envelope(v)[0]


@run
async def test_deadline_at_adapter_entry():
    d, p, a = setup()
    p = with_cost(d, p)
    times = iter([0, 0, 100, 100, 100, 100, 100, 100])
    r = await urim.create_policy_client(adapters=[a], now=lambda: next(times)).decide(d, {}, p, deadline_ms=50)
    assert not a.calls
    assert all(x.cost.reserved_after == "0" and not x.timing.dispatch_started for x in r.attempts)


@pytest.mark.parametrize("field", ["fallback-map", "fallback-string", "cost", "prices", "entry"])
def test_reject_malformed_routing_before_binding_the_client(field):
    definition, policy, adapter = setup()
    raw = to_json(with_cost(definition, policy))
    table = raw["cost"]["prices"]
    if field == "fallback-map":
        raw["on"] = {"provider_unavailable": False}
    elif field == "fallback-string":
        raw["on"] = ""
    elif field == "cost":
        raw["cost"]["maxCosts"] = 0
    elif field == "prices":
        table["entry"] = {}
    else:
        entry = table["entries"][definition.tiers[0].id]
        entry["perCal"] = entry.pop("perCall")

    with pytest.raises(urim.UrimError) as imported:
        urim.RoutingPolicy.from_json(raw)
    with pytest.raises(urim.UrimError) as inline:
        urim.UrimClient(routing=raw, adapters=[adapter])
    assert imported.value.type == inline.value.type == urim.ErrorCode.INVALID_DEFINITION.value
    assert not adapter.calls


def test_price_maps_keep_application_tier_keys_and_unknown_rates():
    definition, policy, _ = setup()
    raw = to_json(with_cost(definition, policy))
    entry = {
        "currency": "USD",
        "perMInputTokens": None,
        "source": None,
    }
    raw["cost"]["prices"]["entries"]["app/other@1"] = entry
    imported = urim.RoutingPolicy.from_json(raw)
    assert to_json(imported.cost.prices.entries["app/other@1"]) == entry
    assert imported.on == tuple(raw["on"])


@pytest.mark.parametrize("shape", ["cycle", "too_deep"])
def test_non_json_routing_is_a_definition_error_before_dispatch(shape):
    definition, policy, adapter = setup()
    raw = to_json(with_cost(definition, policy))
    if shape == "cycle":
        raw["on"] = [raw]
    else:
        value = []
        for _ in range(1200):
            value = [value]
        raw["on"] = value

    with pytest.raises(urim.UrimError) as imported:
        urim.RoutingPolicy.from_json(raw)
    with pytest.raises(urim.UrimError) as inline:
        urim.UrimClient(routing=raw, adapters=[adapter])
    with pytest.raises(urim.UrimError) as typed:
        urim.UrimClient(routing=replace(policy, on=raw["on"]), adapters=[adapter])
    for error in (imported, inline, typed):
        assert error.value.type == urim.ErrorCode.INVALID_DEFINITION.value
    assert not adapter.calls
