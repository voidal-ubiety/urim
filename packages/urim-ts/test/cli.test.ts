import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { main, type CliIo } from "../src/cli.ts";

const memIo = (files: Record<string, string> = {}) => {
  const out: string[] = [];
  const err: string[] = [];

  const io: CliIo = {
    readText: async (p) => {
      const v = files[p];
      if (v === undefined) throw new Error(`ENOENT ${p}`);
      return v;
    },
    writeText: async (p, t) => {
      files[p] = t;
    },
    out: (l) => out.push(l),
    err: (l) => err.push(l),
  };

  return {
    io,
    files,
    out,
    err,
  };
};

const fx = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

test("providers command regenerates constants from a registry", async () => {
  const m = memIo({ "r.json": fx("registry.example.json") });
  assert.equal(await main(["providers", "--registry", "r.json", "--out", "p.ts"], m.io), 0);
  assert.match(m.files["p.ts"]!, /Jev_1_14_0/);
});

test("unknown command prints usage and exits 1", async () =>
  assert.equal(await main(["nope"], memIo().io), 1));

test("bin: --help and -h print usage to stdout and exit 0 (matches urim-py)", () => {
  const bin = new URL("../bin/urim.ts", import.meta.url).pathname;
  for (const flag of ["--help", "-h"]) {
    const r = spawnSync(process.execPath, [bin, flag], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^usage:\n {2}urim providers /);
    assert.equal(r.stderr, "");
  }
});

test("help lists only providers and retired commands do not load inputs", async () => {
  const help = memIo();
  assert.equal(await main(["--help"], help.io), 0);
  assert.deepEqual(help.out, ["usage:", "  urim providers --registry <registry.json> --out <file.ts>"]);
  for (const argv of [
    ["emit", "unreadable.ts", "--out", "retired"],
    [
      "fit",
      "unreadable.ts",
      "--cases",
      "unreadable.jsonl",
      "--fake",
      "unreadable.json",
      "--lock",
      "retired.json",
    ],
  ]) {
    const m = memIo();
    m.io.readText = async () => {
      assert.fail("retired command read a file");
    };
    assert.equal(await main(argv, m.io), 1);
    assert.deepEqual(m.out, []);
    assert.deepEqual(m.err, help.out);
    assert.deepEqual(m.files, {});
  }
});
