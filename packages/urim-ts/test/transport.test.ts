import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient, defineDecision, tier, UrimError } from "../src/index.ts";
import { httpAdapter, openaiDecisions } from "../src/adapters/index.ts";
import { triage, JEV, OPENAI } from "./fixtures.ts";
import { FAKE_SYSTEMONE, FAKE_ENV } from "./fake-systemone.ts";
import { triageOk } from "./wire.ts";

const KEY = "synthetic-not-a-real-key";
const second = tier({
  provider: JEV.provider,
  model: JEV.model,
  version: "1.13.0",
  camp: JEV.camp,
  questionTypes: JEV.questionTypes,
});
const decision = (
  on: ("provider_unavailable" | "timeout" | "rate_limited")[] = ["provider_unavailable", "timeout"],
) =>
  defineDecision({
    ...triage,
    tiers: [JEV, second],
    failover: { on },
  });
const wireOK = () => new Response(JSON.stringify(triageOk(0.9, "data", "jev-1.13.0")), { status: 200 });
const socketError = (code: string) =>
  new TypeError("synthetic private transport message", {
    cause: Object.assign(new Error("synthetic private cause"), { code }),
  });

for (const [code, expected] of [
  ["ECONNREFUSED", "provider_unavailable"],
  ["UND_ERR_CONNECT_TIMEOUT", "timeout"],
] as const)
  test("structured transport fallback: " + code, async () => {
    let calls = 0;
    const fetch = (async () => {
      if (++calls === 1) throw socketError(code);
      return wireOK();
    }) as typeof globalThis.fetch;
    const r = await createClient({
      adapters: [httpAdapter(FAKE_SYSTEMONE)],
      fetch,
      env: { [FAKE_ENV]: KEY },
    }).decide(decision(), { report: "x" });
    assert.ok(r.ok);
    assert.equal(calls, 2);
    assert.deepEqual(
      r.envelope.attempts.map((a) => a.outcome),
      [expected, "ok"],
    );
  });
test("typed adapter error request ID survives a later fallback success", async () => {
  let calls = 0;
  const adapter = {
    provider: JEV.provider,
    async send() {
      if (++calls === 1)
        throw new UrimError("provider_unavailable", "synthetic failure", {
          requestId: "req_failed",
          status: 503,
        });
      return {
        status: 200,
        headers: {},
        body: triageOk(0.9, "data", "jev-1.13.0"),
        latencyMs: 1,
      };
    },
  };
  const r = await createClient({ adapters: [adapter] }).decide(decision(), { report: "x" });
  assert.ok(r.ok);
  assert.equal(r.envelope.requestIds[JEV.id], "req_failed");
});
for (const code of [
  "ECONNRESET",
  "EPIPE",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "UND_ERR_SOCKET",
  "UND_ERR_RES_CONTENT_LENGTH_MISMATCH",
  "ETIMEDOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
])
  test("known runtime code stays typed: " + code, async () => {
    const cause = socketError(code);
    const fetch = (async () => {
      throw cause;
    }) as typeof globalThis.fetch;
    const r = await createClient({
      adapters: [httpAdapter(FAKE_SYSTEMONE)],
      fetch,
      env: { [FAKE_ENV]: KEY },
    }).decide(decision([]), { report: "x" });
    assert.ok(!r.ok);
    assert.equal(
      r.error.type,
      code.includes("TIMEOUT") || code === "ETIMEDOUT" ? "timeout" : "provider_unavailable",
    );
    assert.equal(r.error.cause, cause);
    assert.equal(r.error.status, undefined);
    assert.equal(r.error.requestId, undefined);
    assert.ok(!r.error.message.includes("synthetic private"));
    assert.equal(r.attempts.length, 1);
  });
for (const cause of [
  new TypeError("fetch failed"),
  new Error("implementation defect"),
  socketError("ERR_INVALID_URL"),
  socketError("CERT_HAS_EXPIRED"),
  socketError("UND_ERR_CLOSED"),
  socketError("UND_ERR_DESTROYED"),
  socketError("UND_ERR_INVALID_ARG"),
  { code: "ECONNREFUSED" },
  new DOMException("not caller cancellation", "AbortError"),
])
  test("unknown/configuration/programming failures stay internal: " + String(cause), async () => {
    let calls = 0;
    const fetch = (async () => {
      calls++;
      throw cause;
    }) as typeof globalThis.fetch;
    const r = await createClient({
      adapters: [httpAdapter(FAKE_SYSTEMONE)],
      fetch,
      env: { [FAKE_ENV]: KEY },
    }).decide(decision(), { report: "x" });
    assert.ok(!r.ok);
    assert.equal(r.error.type, "internal");
    assert.equal(r.error.cause, cause);
    assert.equal(calls, 1);
  });
test("structured extraction does not invoke getters or traverse cyclic causes", async () => {
  let gets = 0;
  const accessor = new TypeError("unknown");
  Object.defineProperty(accessor, "code", {
    get() {
      gets++;
      return "ECONNREFUSED";
    },
  });
  const cyclic = new TypeError("unknown");
  Object.defineProperty(cyclic, "cause", { value: cyclic });
  for (const cause of [accessor, cyclic]) {
    const r = await createClient({
      adapters: [httpAdapter(FAKE_SYSTEMONE)],
      fetch: (async () => {
        throw cause;
      }) as typeof fetch,
      env: { [FAKE_ENV]: KEY },
    }).decide(decision(), { report: "x" });
    assert.ok(!r.ok && r.error.type === "internal");
  }
  assert.equal(gets, 0);
});
const bodyFault = (status: number, cause: Error) =>
  new Response(
    new ReadableStream({
      start(c) {
        c.error(cause);
      },
    }),
    { status, headers: { "X-Request-Id": "req_body", "Retry-After": "2" } },
  );
const observedDescriptor = { ...FAKE_SYSTEMONE, requestIdHeader: "x-request-id" };
const directReq = {
  tierId: JEV.id,
  camp: JEV.camp,
  path: "/v1/systemone",
  url: FAKE_SYSTEMONE.url,
  body: {},
};
for (const [status, expected] of [
  [200, "provider_unavailable"],
  [401, "auth"],
  [429, "rate_limited"],
  [503, "provider_unavailable"],
] as const)
  test("body transfer fault preserves observed HTTP identity: " + status, async () => {
    const cause = socketError("ECONNRESET");
    await assert.rejects(
      httpAdapter(observedDescriptor).send(directReq, {
        signal: new AbortController().signal,
        credential: KEY,
        fetch: (async () => bodyFault(status, cause)) as typeof fetch,
      }),
      (e: unknown) => {
        assert.ok(e instanceof UrimError);
        assert.equal(e.type, expected);
        assert.equal(e.status, status);
        assert.equal(e.requestId, "req_body");
        assert.equal(e.retryAfterMs, 2000);
        assert.equal(e.cause, cause);
        return true;
      },
    );
  });
test("body-read HTTP identity survives configured fallback without false success", async () => {
  let calls = 0;
  const fetch = (async () =>
    ++calls === 1
      ? bodyFault(503, socketError("UND_ERR_BODY_TIMEOUT"))
      : wireOK()) as typeof globalThis.fetch;
  const r = await createClient({
    adapters: [httpAdapter(observedDescriptor)],
    fetch,
    env: { [FAKE_ENV]: KEY },
  }).decide(decision(), { report: "x" });
  assert.ok(r.ok);
  assert.equal(calls, 2);
  assert.equal(r.envelope.requestIds[JEV.id], "req_body");
  assert.equal(r.envelope.attempts[0]?.outcome, "provider_unavailable");
});
for (const [status, expected] of [
  [401, "auth"],
  [429, "rate_limited"],
  [503, "provider_unavailable"],
] as const)
  for (const body of ["", "<html>upstream failure</html>"])
    test("HTTP errors retain status/category with empty or HTML body: " + status + body.length, async () => {
      const r = await createClient({
        adapters: [openaiDecisions()],
        fetch: (async () =>
          new Response(body, {
            status,
            headers: { "X-Request-Id": "req_http", "Retry-After": "2" },
          })) as typeof fetch,
        env: { OPENAI_API_KEY: KEY },
      }).decide(
        defineDecision({
          ...triage,
          tiers: [OPENAI],
          failover: { on: [] },
        }),
        { report: "x" },
      );
      assert.ok(!r.ok);
      assert.equal(r.error.type, expected);
      assert.equal(r.error.status, status);
      assert.equal(r.error.requestId, "req_http");
      assert.equal(r.error.retryAfterMs, 2000);
    });
test("pre-cancel and cancellation during network failure never send/fallback", async () => {
  const aborted = new AbortController();
  aborted.abort();
  let calls = 0;
  const fn = (async () => {
    calls++;
    return wireOK();
  }) as typeof fetch;
  await assert.rejects(
    httpAdapter(FAKE_SYSTEMONE).send(directReq, {
      signal: aborted.signal,
      credential: KEY,
      fetch: fn,
    }),
    { type: "cancelled" },
  );
  assert.equal(calls, 0);
  const ctl = new AbortController();
  const r = await createClient({
    adapters: [httpAdapter(FAKE_SYSTEMONE)],
    env: { [FAKE_ENV]: KEY },
    fetch: (async () => {
      calls++;
      ctl.abort();
      throw socketError("ECONNRESET");
    }) as typeof fetch,
  }).decide(decision(), { report: "x" }, { signal: ctl.signal });
  assert.ok(!r.ok);
  assert.equal(r.error.type, "cancelled");
  assert.equal(calls, 1);
});
test("transport timeout can fall back but total deadline is never reset", async () => {
  const third = tier({
    provider: JEV.provider,
    model: "unused-fixture",
    version: "1",
    camp: JEV.camp,
    questionTypes: JEV.questionTypes,
  });
  const d = defineDecision({ ...decision(), tiers: [JEV, second, third] });
  let calls = 0;
  const fetch = (async () => {
    if (++calls === 1) throw socketError("ECONNREFUSED");
    return await new Promise(() => {});
  }) as typeof globalThis.fetch;
  const r = await createClient({
    adapters: [httpAdapter(FAKE_SYSTEMONE)],
    fetch,
    env: { [FAKE_ENV]: KEY },
    now: () => 0,
  }).decide(d, { report: "x" }, { deadlineMs: 5 });
  assert.ok(!r.ok);
  assert.equal(r.error.type, "all_tiers_failed");
  assert.deepEqual(
    r.attempts.map((a) => a.outcome),
    ["provider_unavailable", "timeout", "timeout"],
  );
  assert.equal(calls, 2);
});
test("no policy means no retry and terminal cause stays inspectable without message leakage", async () => {
  const cause = socketError("ECONNREFUSED");
  let calls = 0;
  const settled: unknown[] = [];
  const r = await createClient({
    adapters: [httpAdapter(FAKE_SYSTEMONE)],
    fetch: (async () => {
      calls++;
      throw cause;
    }) as typeof fetch,
    env: { [FAKE_ENV]: KEY },
    onSettled: (value) => {
      settled.push(value);
    },
  }).decide(decision([]), { report: "x" });
  assert.ok(!r.ok && r.error.type === "provider_unavailable");
  assert.equal(calls, 1);
  assert.equal(r.error.cause, cause);
  assert.equal(
    JSON.stringify({
      message: r.error.message,
      attempts: r.attempts,
      settled,
    }).includes("synthetic private"),
    false,
  );
});
test("serialization defects stay outside transport classification", async () => {
  const body: any = {};
  body.self = body;
  let calls = 0;
  await assert.rejects(
    httpAdapter(FAKE_SYSTEMONE).send(
      { ...directReq, body },
      {
        signal: new AbortController().signal,
        credential: KEY,
        fetch: (async () => {
          calls++;
          return wireOK();
        }) as typeof fetch,
      },
    ),
    TypeError,
  );
  assert.equal(calls, 0);
});
test("actual unsignalled timeout and direct socket codes are typed without using names alone", async () => {
  for (const [cause, expected] of [
    [new DOMException("synthetic timeout", "TimeoutError"), "timeout"],
    [Object.assign(new Error("synthetic socket"), { code: "ECONNREFUSED" }), "provider_unavailable"],
    [Object.assign(new Error("synthetic defect"), { name: "TimeoutError" }), "internal"],
  ] as const) {
    const r = await createClient({
      adapters: [httpAdapter(FAKE_SYSTEMONE)],
      env: { [FAKE_ENV]: KEY },
      fetch: (async () => {
        throw cause;
      }) as typeof fetch,
    }).decide(decision([]), { report: "x" });
    assert.ok(!r.ok);
    assert.equal(r.error.type, expected);
    assert.equal(r.error.cause, cause);
  }
});
test("exhausted fallback keeps the final typed error and its original cause", async () => {
  const cause = socketError("ECONNREFUSED");
  let calls = 0;
  const r = await createClient({
    adapters: [httpAdapter(FAKE_SYSTEMONE)],
    env: { [FAKE_ENV]: KEY },
    fetch: (async () => {
      calls++;
      throw cause;
    }) as typeof fetch,
  }).decide(decision(), { report: "x" });
  assert.ok(!r.ok && r.error.type === "all_tiers_failed");
  assert.equal(calls, 2);
  assert.ok(r.error.cause instanceof UrimError && r.error.cause.type === "provider_unavailable");
  assert.equal(r.error.cause.cause, cause);
});
test("invalid observed HTTP metadata stays unknown on a body fault", async () => {
  for (const status of [0, 600, 200.5]) {
    const fetch = (async () => ({
      status,
      headers: new Headers(),
      text: async () => {
        throw socketError("ECONNRESET");
      },
    })) as unknown as typeof globalThis.fetch;
    await assert.rejects(
      httpAdapter(FAKE_SYSTEMONE).send(directReq, {
        signal: new AbortController().signal,
        credential: KEY,
        fetch,
      }),
      (e: unknown) => {
        assert.ok(e instanceof UrimError);
        assert.equal(e.type, "provider_unavailable");
        assert.equal(e.status, undefined);
        return true;
      },
    );
  }
});
