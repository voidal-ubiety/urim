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

test("help lists provider generation and comparison and retired commands do not load inputs", async () => {
  const help = memIo();
  assert.equal(await main(["--help"], help.io), 0);
  assert.ok(help.out.some(line => line.includes("urim man")));
  assert.match(help.out[1]!, /^  urim providers /);
  assert.match(help.out[2]!, /^  urim eval compare /);
  assert.match(help.out[3]!, /^  urim eval inspect /);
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

test("compare rejects ambiguous transport selection before reading a case or decision", async () => {
  const memory = memIo();
  memory.io.readText = async () => { assert.fail("invalid comparison read files"); };
  const code = await main([
    "eval", "compare", "--decision", "decision.mts", "--cases", "cases.jsonl",
    "--out", "report.jsonl", "--live", "--recordings", "native.jsonl",
  ], memory.io);
  assert.equal(code, 1);
  assert.match(memory.err[0]!, /at most one transport mode/);
  assert.deepEqual(memory.files, {});
});

test("comparison help and the offline manual work without decision inputs", async () => {
  for (const args of [["eval", "compare", "-h"], ["help", "eval", "compare"], ["man"]]) {
    const m = memIo();
    assert.equal(await main(args, m.io), 0);
    assert.match(m.out.join("\n"), /SVG charts beside the Markdown file/);
    assert.deepEqual(m.files, {});
  }
  assert.equal(await main(["help", "eval", "typo"], memIo().io), 1);
});
