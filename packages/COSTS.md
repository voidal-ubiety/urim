# Cost estimates and time allocation

V1 `Budget { maxCost, currency }` remains a **per-attempt estimated cap**, applied when legacy
`failover.on` includes `budget`. Two estimates of 0.06 can both run under a 0.10 V1 cap. Existing
V1 explain, numeric fields and envelopes keep their behavior; this is not a total-billing ceiling.

The explicit [Policy-based development client](DECISIONS.md#explicit-development-client-and-quality-fallback) adds
optional `RoutingPolicy.cost` and per-target `timeoutMs`:

```ts
const policy = {
  targets: [
    {
      tierId: primary.id,
      capability: primaryProfile,
      timeoutMs: 200,
    },
    { tierId: secondary.id, capability: secondaryProfile },
  ],
  on: ["timeout", "provider_unavailable", "acceptance_failed", "budget"],
  cost: {
    mode: "total_estimated_exposure",
    maxCost: 0.1,
    currency: "USD",
    prices: datedPriceTable,
  },
};
const plan = policyClient.explain(resolvedDecision, inputValue, policy, { deadlineMs: 1500 });
const result = await policyClient.decide(resolvedDecision, inputValue, policy, { deadlineMs: 1500 });
```

Python uses `CostPolicy(mode, max_cost, currency, prices=None)`, `RoutingTarget(..., timeout_ms=...)`,
`RoutingPolicy(..., cost=...)` and `client.explain(...)`. Use the existing `PriceTable` or
`parse_price_table`; optional row `source` survives in both ports. Policy/prices are snapshotted before
callbacks; schema/preparation runs once per decide or explain operation. Separate operations each
call caller preparation.

`total_estimated_exposure` gates the sum of **known estimates in this decide call**. It reserves an
estimate immediately before entering the adapter and retains it after rejection, refusal, transport
error, timeout, cancellation or an unknown remote outcome. Two 0.06 estimates under 0.10 admit at most
one known reservation. Explicit `per_attempt_estimate` caps each attempt separately while reporting
accumulated known estimates. Concurrent or later decide calls have separate state; this is not an
account-wide, process-wide or private orchestration ledger.

A configured cap always gates known estimates. `on: ["budget"]` permits recording `skipped_budget`
and trying a cheaper compatible tier. Otherwise the call stops with `budget`; exhausting those skips
also returns `budget`. Earlier useful native outcomes remain in attempts. Pre-call skips, cancellation
and exhausted deadlines do not create reservations or reported provider work.

**Unknown prices remain allowed under D5.** Missing rows, absent/null input prices and currency
mismatches yield null estimates and explicit reasons. Started unpriced attempts are counted separately;
null never becomes zero. This caps known estimates, not total unknown exposure or provider invoices.
Timeout/failure does not prove remote work stopped, cost nothing or was refunded. Billing stays unknown
for every started attempt; native token counts remain separately in its projection. The development
client does not invent provider-reported cost from a price table.

Flat `perCall` wins. Otherwise the existing UTF-8 byte length of compiled native JSON can serve as an
**unverified input-token proxy**, multiplied by `perMInputTokens` and divided by 1,000,000. `inputBytes`
is bytes, not measured tokens. Output charges, prompt overhead, tokenizer behavior and price correctness
are not bounded by that calculation; an output-only rate cannot establish a pre-call estimate. Table
identity/date/URL and optional row source are caller configuration, not freshness/truth attestations.
There is no price lookup, currency conversion or implicit minor-unit scaling.

Limits/prices use their canonical decimal representation. Monetary trace values (`estimate`,
`limit`, `reservedBefore`, `reservedAfter`) are exact nonnegative decimal **strings in major currency
units**, with no exponent or redundant zeroes. This preserves boundaries such as 0.1 + 0.2 = 0.3
without widening the cap with a floating-point tolerance. Known zero is `"0"`; unknown is null.
Malformed, negative or nonfinite limits/prices reject before I/O. V1 numeric fields are unchanged.

An optional positive per-target allocation uses the smaller of `timeoutMs` and remaining original
total time. Allocation/transport timeouts advance only under configured timeout fallback; they never
reset total time or release exposure. After the total timer fires, later eligible tiers record timeout
without I/O. Cancellation stops advancement. Total deadline/cancellation are also checked at adapter
entry before reservation; a delayed start after observed expiry cannot acquire fresh time. Local
abort cannot prove already-started remote work stopped. Client defaults/per-call disable remain.

Optional `DecisionAttempt.cost` records estimate/source/table, mode/currency/limit, known reservations,
unpriced-start counts and `billing: "unknown" | "not_dispatched"`. Optional `timing` records allocation,
measured remaining total/effective timeout in milliseconds, timeout origin (`attempt`, `total`,
`transport` or null) and adapter-start observation. The reader validates shape, units and arithmetic/
chain consistency, not truthful prices or upstream history. Older ordered frames remain readable.

Explain shares compilation, estimation and admission calculations. With static tier order,
`all_reached_attempts_fall_back` assumes earlier eligible calls run before later admissions.
With contextual routing, `conditional_on_attempt_failure` follows any known budget rejection to its
configured target. The steps reach the first planned call or stop. A call's `onFailure` field
(`on_failure` in Python) contains each reason-specific continuation and its own steps. Every
alternative starts from the reservation after the common call. The planner never sums reservations
from separate alternatives.

Explain performs no I/O. Responses, elapsed time, account access, credential readiness and final
dispatch remain unknown until execution. A target timeout is configuration. Execution measures
the time remaining at each attempt.

Production admission requires [registered execution locks](IDENTITY.md) covering cost/time
configuration and named behavior revisions. A per-call deadline may only narrow its pinned default. Independent complete wire
conformance and authorized live verification remain separate. No automatic retries, paid experiments,
calibration, private DB/cache dependency, cross-call accounting or release occurs here.
