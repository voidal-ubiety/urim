import { test } from "node:test";
import assert from "node:assert/strict";
import * as urim from "../src/index.ts";

import { runFit } from "../src/fit.ts";
import { JEV, triage } from "./fixtures.ts";
const legacy = urim.defineDecision({
  ...triage,
  tiers: [JEV],
  thresholds: {},
} as any);
test("explicit ordered emit/lock API exists separately from legacy formats", () => {
  assert.equal(typeof urim.emitExecution, "function");
  assert.equal(typeof urim.createExecutionLock, "function");
});
test("V1 prod rejects a deliberately wrong nonnull descriptor pin", () => {
  const lock: urim.Lock = {
    lock: 1,
    contract: { id: legacy.contract, hash: urim.emit(legacy).hash },
    tiers: [{ id: JEV.id, descriptorHash: "sha256:deliberately-wrong" }],
    cuts: {},
  };
  assert.throws(
    () =>
      urim.createClient({
        mode: "prod",
        decisions: [legacy],
        locks: [lock],
        adapters: [urim.fakeProvider({})],
      }),
    (e) => e instanceof urim.UrimError && e.type === "lock_violation",
  );
});
test("fit binds a descriptor that is actually in the registry", async () => {
  const r = await runFit({
    def: legacy,
    cases: [],
    adapters: [urim.fakeProvider({})],
    repeat: 1,
    yes: true,
    now: () => 0,
  });
  assert.equal(r.status, "ok");
  if (r.status === "ok")
    assert.equal(
      r.lock.tiers?.[0]?.descriptorHash,
      urim.sha256(
        urim.canonicalize({ ...urim.DESCRIPTORS[JEV.provider], confidenceUnavailableSentinel: false }),
      ),
    );
});
import { identityFixture } from "./identity-fixture.ts";
import { readFileSync } from "node:fs";
const prod = (s: ReturnType<typeof identityFixture>, extra: Partial<urim.PolicyClientOptions> = {}) => {
  const deps = { ...s.deps, ...extra };
  const lock = urim.createExecutionLock(urim.createPolicyClient(deps).emit(s.definition, s.policy));
  return urim.createPolicyClient({
    ...deps,
    mode: "prod",
    registrations: [
      {
        definition: s.definition,
        policy: s.policy,
        lock,
      },
    ],
  });
};
const versionCases = JSON.parse(
  readFileSync(new URL("../../contracts/poc-1/lock-versions.json", import.meta.url), "utf8"),
);
for (const c of versionCases.cases)
  for (const location of ["outer", "inner", "both"])
    test(`portable lock numeric versions: ${c.id}/${location}`, () => {
      const s = identityFixture(),
        emitted = urim.createPolicyClient(s.deps).emit(s.definition, s.policy);
      const expected = urim.serializeExecutionLock(urim.createExecutionLock(emitted));
      const value = JSON.parse(expected),
        version = JSON.parse(c.jsonLiteral);
      if (location !== "inner") value.lock = version;
      if (location !== "outer") value.execution.urimContract = version;
      // Inner unsupported versions must fail independently of a corrupt self-hash.
      value.contract.hash = urim.sha256(urim.canonicalize(value.execution));
      if (c.corruptHash) value.contract.hash = "sha256:" + "0".repeat(64);
      const parsed = urim.parseExecutionLock(value);
      assert.equal(parsed.ok, c.accepted);
      if (parsed.ok) {
        assert.equal(parsed.lock.contract.hash, emitted.hash);
        assert.equal(urim.serializeExecutionLock(parsed.lock), expected);
        urim.validateExecutionLock(parsed.lock, emitted);
      } else assert.throws(() => urim.validateExecutionLock(value, emitted), { type: "lock_violation" });
    });
test("descriptive lock APIs preserve versioned parsing and identity validation", () => {
  const fixture = identityFixture();
  const emitted = urim.createPolicyClient(fixture.deps).emit(fixture.definition, fixture.policy);
  const archive = JSON.parse(
    readFileSync(new URL("../../shared-fixtures/identity.vectors.json", import.meta.url), "utf8"),
  );
  const raw: unknown = JSON.parse(archive.lock);
  const parsed = urim.parseExecutionLock(raw);
  assert.ok(parsed.ok);
  const lock: urim.ExecutionLock = parsed.lock;
  assert.equal(urim.parseExecutionLock.name, "parseExecutionLock");
  assert.equal(urim.validateExecutionLock.name, "validateExecutionLock");
  assert.equal(urim.serializeExecutionLock(lock), archive.lock);
  assert.equal(lock.contract.hash, emitted.hash);
  urim.validateExecutionLock(lock, emitted);

  const changed = urim
    .createPolicyClient({ ...fixture.deps, hookIds: { input: "fixture/input-2" } })
    .emit(fixture.definition, fixture.policy);
  assert.throws(() => urim.validateExecutionLock(lock, changed), { type: "lock_violation" });
  assert.equal(urim.parseLock(raw).ok, false);
  for (const invalid of [
    { ...lock, lock: 1 },
    { ...lock, contract: { ...lock.contract, hash: "sha256:" + "0".repeat(64) } },
  ]) {
    assert.equal(urim.parseExecutionLock(invalid).ok, false);
    assert.equal(urim.parseExecutionLock(invalid).ok, false);
  }
  assert.equal(fixture.calls.length, 0);
});
test("Execution document and lock bytes match a portable cross-port fixture; array order stays significant", () => {
  const s = identityFixture(),
    emitted = urim.createPolicyClient(s.deps).emit(s.definition, s.policy);
  const expected = JSON.parse(
    readFileSync(new URL("../../shared-fixtures/identity.vectors.json", import.meta.url), "utf8"),
  );
  assert.equal(emitted.json, expected.json);
  assert.equal(emitted.hash, expected.hash);
  assert.equal(urim.serializeExecutionLock(urim.createExecutionLock(emitted)), expected.lock);
  const reversed = urim.defineResolvedDecision({
    ...s.definition,
    questions: [...s.definition.questions].reverse(),
  });
  assert.notEqual(urim.createPolicyClient(s.deps).emit(reversed, s.policy).hash, emitted.hash);
  assert.equal(s.calls.length, 0);
});
test("pure emission does not parse/prepare or send; missing identities remain explicit", () => {
  const s = identityFixture();
  let parses = 0,
    prepares = 0;
  const d = urim.defineResolvedDecision({
    ...s.definition,
    input: {
      parse() {
        parses++;
        throw Error("parse");
      },
      toJSONSchema: () => ({ type: "object" }),
    },
    prepare() {
      prepares++;
      throw Error("prepare");
    },
  });
  const e = urim
    .createPolicyClient({ adapters: [{ ...s.adapter, revision: undefined } as any] })
    .emit(d, s.policy);
  assert.deepEqual(e.limitations, [
    "unbound callback: input",
    "unbound callback: prepare",
    `unbound adapter: ${JEV.id}`,
  ]);
  assert.throws(() => urim.createExecutionLock(e), { type: "lock_violation" });
  assert.equal(parses + prepares + s.calls.length, 0);
});
test("registered prod dispatches; unregistered/changed policy/hook/adapter fail without another send", async () => {
  const s = identityFixture(),
    c = prod(s);
  const r = await c.decide(s.definition, {}, s.policy);
  assert.ok(r.ok);
  if (r.ok) {
    assert.equal(r.envelope.modelIdentity.resolved, null);
  }
  let bad = await c.decide(urim.defineResolvedDecision(s.definition), {}, s.policy);
  assert.equal(!bad.ok && bad.error.type, "lock_violation");
  bad = await c.decide(s.definition, {}, { ...s.policy, captureRaw: true });
  assert.equal(!bad.ok && bad.error.type, "lock_violation");
  s.adapter.revision = "changed";
  bad = await c.decide(s.definition, {}, s.policy);
  assert.equal(!bad.ok && bad.error.type, "lock_violation");
  assert.equal(s.calls.length, 1);
  const t = identityFixture(),
    lock = urim.createExecutionLock(urim.createPolicyClient(t.deps).emit(t.definition, t.policy));
  assert.throws(
    () =>
      urim.createPolicyClient({
        ...t.deps,
        hookIds: { input: "other" },
        mode: "prod",
        registrations: [
          {
            definition: t.definition,
            policy: t.policy,
            lock,
          },
        ],
      }),
    { type: "lock_violation" },
  );
});
test("descriptor or adapter changes during an asynchronous send stop decode and fallback", async () => {
  for (const kind of ["adapter", "descriptor"]) {
    const s = identityFixture();
    const original = urim.DESCRIPTORS[JEV.provider]!;
    const send = s.adapter.sendCompiled;
    s.adapter.sendCompiled = async (c, io) => {
      const r = await send(c, io);
      await Promise.resolve();
      if (kind === "adapter") s.adapter.revision = "changed";
      else
        (urim.DESCRIPTORS as any)[JEV.provider] = {
          ...original,
          sources: ["https://example.invalid/changed"],
        };
      return r;
    };
    try {
      const r = await prod(s).decide(s.definition, {}, s.policy);
      assert.equal(!r.ok && r.error.type, "lock_violation");
      assert.equal(r.envelope, null);
      assert.equal(r.attempts[0]?.timing?.dispatchStarted, true);
      assert.equal(s.calls.length, 1);
    } finally {
      (urim.DESCRIPTORS as any)[JEV.provider] = original;
    }
  }
});
test("prod deadline may narrow but cannot widen or disable pinned total", async () => {
  const s = identityFixture(),
    c = prod(s, { deadlineMs: 1000 });
  for (const ms of [null, 2000]) {
    const r = await c.decide(s.definition, {}, s.policy, { deadlineMs: ms });
    assert.equal(!r.ok && r.error.type, "lock_violation");
  }
  assert.equal(s.calls.length, 0);
  assert.ok((await c.decide(s.definition, {}, s.policy, { deadlineMs: 500 })).ok);
});
test("corruption/unknown versions/unbound/unknown fields are rejected with typed lock failure", () => {
  const s = identityFixture(),
    base = urim.createExecutionLock(urim.createPolicyClient(s.deps).emit(s.definition, s.policy));
  for (const patch of [
    (v: any) => (v.lock = 1),
    (v: any) => (v.execution.urimContract = 3),
    (v: any) => (v.contract.hash = "sha256:bad"),
    (v: any) => (v.execution.behaviors.cost = "unknown"),
    (v: any) => (v.execution.bindings.hooks.input = null),
    (v: any) => (v.execution.extra = "unknown"),
  ]) {
    const v: any = structuredClone(base);
    patch(v);
    if (v.contract.hash !== "sha256:bad") v.contract.hash = urim.sha256(urim.canonicalize(v.execution));
    assert.equal(urim.parseExecutionLock(v).ok, false);
    assert.throws(
      () => urim.validateExecutionLock(v, urim.createPolicyClient(s.deps).emit(s.definition, s.policy)),
      { type: "lock_violation" },
    );
  }
});
test("declared IDs do not pretend to detect callback closure changes", () => {
  const s = identityFixture();
  let value = 1;
  const d = urim.defineResolvedDecision({ ...s.definition, prepare: (x) => ({ x, value }) });
  const c = urim.createPolicyClient({
    ...s.deps,
    hookIds: { input: "fixture/input-1", prepare: "fixture/prep-1" },
  });
  const first = c.emit(d, s.policy);
  value = 2;
  assert.equal(c.emit(d, s.policy).hash, first.hash);
});
test("V1 fit refuses descriptor drift while retaining legacy null/missing readability", async () => {
  const original = urim.DESCRIPTORS[JEV.provider]!;
  try {
    await assert.rejects(
      runFit({
        def: legacy,
        cases: [],
        adapters: [urim.fakeProvider({})],
        repeat: 1,
        yes: true,
        now: () => {
          (urim.DESCRIPTORS as any)[JEV.provider] = {
            ...original,
            sources: ["https://example.invalid/changed"],
          };
          return 0;
        },
      }),
      { type: "lock_violation" },
    );
  } finally {
    (urim.DESCRIPTORS as any)[JEV.provider] = original;
  }
  for (const tiers of [undefined, [{ id: JEV.id, descriptorHash: null }]]) {
    const lock: urim.Lock = {
      lock: 1,
      contract: { id: legacy.contract, hash: urim.emit(legacy).hash },
      cuts: {},
      ...(tiers === undefined ? {} : { tiers }),
    };
    assert.ok(urim.parseLock(lock).ok);
    assert.doesNotThrow(() =>
      urim.createClient({
        mode: "prod",
        decisions: [legacy],
        locks: [lock],
        adapters: [urim.fakeProvider({})],
      }),
    );
  }
});
test("V1 nonnull pins are checked again after transport before accepting a reply", async () => {
  const s = identityFixture(),
    original = urim.DESCRIPTORS[JEV.provider]!;
  const pin = JSON.parse(
    JSON.parse(readFileSync(new URL("../../shared-fixtures/identity.vectors.json", import.meta.url), "utf8"))
      .json,
  ).pins[0].descriptorHash;
  const lock: urim.Lock = {
    lock: 1,
    contract: { id: legacy.contract, hash: urim.emit(legacy).hash },
    cuts: {},
    tiers: [{ id: JEV.id, descriptorHash: pin }],
  };
  const adapter: urim.Adapter = {
    provider: "*",
    async send() {
      (urim.DESCRIPTORS as any)[JEV.provider] = { ...original, sources: ["https://example.invalid/changed"] };
      return {
        status: 200,
        headers: {},
        body: {},
        latencyMs: 0,
      };
    },
  };
  try {
    const r = await urim
      .createClient({
        mode: "prod",
        decisions: [legacy],
        locks: [lock],
        adapters: [adapter],
      })
      .decide(legacy, { report: "x" });
    assert.equal(!r.ok && r.error.type, "lock_violation");
    assert.ok(!r.ok);
    assert.equal(r.attempts.length, 1);
  } finally {
    (urim.DESCRIPTORS as any)[JEV.provider] = original;
  }
  assert.equal(s.calls.length, 0);
});
test("policy revisions, quality, cost, timeout and hook IDs all participate in identity", () => {
  const s = identityFixture(),
    c = urim.createPolicyClient(s.deps),
    e = c.emit(s.definition, s.policy);
  for (const p of [
    { ...s.policy, on: ["timeout"] },
    {
      ...s.policy,
      cost: {
        mode: "total_estimated_exposure",
        maxCost: 1,
        currency: "USD",
      },
    },
    { ...s.policy, targets: s.policy.targets.map((t) => ({ ...t, timeoutMs: 100 })) },
    {
      ...s.policy,
      targets: s.policy.targets.map((t) => ({
        ...t,
        quality: [
          {
            questionId: "10",
            metric: "binary_margin_v1",
            cutoff: 0.5,
          },
        ],
      })),
    },
    {
      ...s.policy,
      targets: s.policy.targets.map((t) => ({ ...t, capability: { ...t.capability!, revision: "2" } })),
    },
  ] as urim.RoutingPolicy[]) {
    assert.notEqual(c.emit(s.definition, p).hash, e.hash);
    assert.throws(() => urim.validateExecutionLock(urim.createExecutionLock(e), c.emit(s.definition, p)), {
      type: "lock_violation",
    });
  }
});
test("prototype names are unknown descriptors rather than registry entries", () => {
  const s = identityFixture(),
    t = urim.tier({
      provider: "constructor",
      model: "synthetic",
      version: "1",
      camp: "systemone",
      questionTypes: ["noul"],
    });
  const d = urim.defineResolvedDecision({ ...s.definition, tiers: [t] });
  const p = {
    ...s.policy,
    targets: [
      {
        tierId: t.id,
        endpoint: s.policy.targets[0]!.endpoint!,
        capability: {
          ...s.policy.targets[0]!.capability!,
          provider: t.provider,
          model: t.model,
        },
      },
    ],
  };
  const e = urim.createPolicyClient(s.deps).emit(d, p);
  assert.deepEqual(e.limitations, [`unbound descriptor: ${t.id}`]);
  assert.throws(() => urim.createExecutionLock(e), { type: "lock_violation" });
});
import { httpAdapter } from "../src/adapters/index.ts";
import { FAKE_SYSTEMONE, FAKE_ENV } from "./fake-systemone.ts";
test("older response and HTTP declarations require reviewed lock regeneration", () => {
  const s = identityFixture(),
    deps = { ...s.deps, adapters: [httpAdapter(FAKE_SYSTEMONE)] };
  const emitted = urim.createPolicyClient(deps).emit(s.definition, s.policy),
    base = urim.createExecutionLock(emitted);
  for (const kind of ["response", "transport"]) {
    const old: any = structuredClone(base);
    if (kind === "response") old.execution.behaviors.response = "urim/response-1";
    else
      old.execution.pins[0].adapter.revision = old.execution.pins[0].adapter.revision.replace(
        "urim/http-3/",
        "urim/http-2/",
      );
    old.contract.hash = urim.sha256(urim.canonicalize(old.execution));
    assert.throws(
      () =>
        urim.createPolicyClient({
          ...deps,
          mode: "prod",
          registrations: [
            {
              definition: s.definition,
              policy: s.policy,
              lock: old,
            },
          ],
        }),
      { type: "lock_violation" },
    );
  }
  assert.equal(s.calls.length, 0);
});
test("registered shipped HTTP adapter uses exact compiled scope and keeps rotating credentials out of identity", async () => {
  const s = identityFixture();
  let calls = 0,
    parses = 0,
    prepares = 0,
    settled = 0;
  const d = urim.defineResolvedDecision({
    ...s.definition,
    input: {
      parse(value) {
        parses++;
        return { ok: true, value };
      },
      toJSONSchema: () => ({ type: "object" }),
    },
    prepare(value) {
      prepares++;
      return value;
    },
  });
  const env: Record<string, string> = { [FAKE_ENV]: "synthetic-credential-1" };
  const fetchFn = (async (_url: any, opts: any) => {
    const expected = calls++ === 0 ? "synthetic-credential-1" : "synthetic-credential-2";
    assert.ok(opts.headers.authorization === `Bearer ${expected}`);
    assert.equal(opts.redirect, "error");
    const body = JSON.parse(opts.body);
    assert.deepEqual(body.state, {});
    return Response.json({
      model: body.model,
      usage: { input_tokens: 1, output_tokens: 1 },
      answers: { "10": { type: "noul", noul: 0.9 }, "2": { type: "noul", noul: 0.8 } },
    });
  }) as typeof fetch;
  const deps = {
    adapters: [httpAdapter(FAKE_SYSTEMONE)],
    env,
    fetch: fetchFn,
    onSettled: () => {
      settled++;
    },
    hookIds: {
      input: "fixture/input-1",
      prepare: "fixture/prep-1",
      transport: "fixture/transport-1",
      onSettled: "fixture/settled-1",
    },
  };
  const dev = urim.createPolicyClient(deps),
    emitted = dev.emit(d, s.policy),
    lock = urim.createExecutionLock(emitted);
  assert.equal(parses + prepares + calls, 0);
  assert.ok(!emitted.json.includes("synthetic-credential"));
  const registrations = [
    {
      definition: d,
      policy: s.policy,
      lock,
    },
  ];
  const before = urim.createPolicyClient({
    ...deps,
    mode: "prod",
    registrations,
  });
  env[FAKE_ENV] = "synthetic-credential-2";
  const after = urim.createPolicyClient({
    ...deps,
    mode: "prod",
    registrations,
  });
  for (const client of [before, after]) {
    assert.ok((await client.decide(d, {}, s.policy)).ok);
    await client.flush();
    assert.equal(client.emit(d, s.policy).hash, emitted.hash);
  }
  assert.equal(calls, 2);
  assert.equal(parses, 2);
  assert.equal(prepares, 2);
  assert.equal(settled, 2);
});
test("pin mutation between admission and adapter entry cannot start transport or reserve exposure", async () => {
  const s = identityFixture();
  let n = 0;
  const now = () => {
    if (++n === 2) s.adapter.revision = "changed";
    return 0;
  };
  const c = prod(s, { now, hookIds: { ...s.deps.hookIds, clock: "fixture/clock-1" } }),
    r = await c.decide(s.definition, {}, s.policy);
  assert.equal(!r.ok && r.error.type, "lock_violation");
  assert.equal(s.calls.length, 0);
  assert.equal(r.attempts[0]?.timing?.dispatchStarted, false);
});

test("a matching hash cannot turn a fallback map into a valid execution policy", () => {
  const { deps, definition, policy } = identityFixture();
  const emitted = urim.createPolicyClient(deps).emit(definition, policy);
  const raw = JSON.parse(urim.serializeExecutionLock(urim.createExecutionLock(emitted)));
  raw.execution.policy.on = { provider_unavailable: false };
  raw.contract.hash = urim.sha256(urim.canonicalize(raw.execution));
  assert.equal(urim.parseExecutionLock(raw).ok, false);
});
