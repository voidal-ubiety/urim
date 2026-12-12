#!/usr/bin/env node
// Bind the CLI to the real filesystem. Only explicit live comparisons use the network.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { main } from "../src/cli.ts";

const code = await main(process.argv.slice(2), {
  readText: (p) => readFile(p, "utf8"),
  writeText: async (p, t) => {
    await mkdir(dirname(p), { recursive: true });
    await writeFile(p, t);
  },
  out: (l) => {
    process.stdout.write(`${l}\n`);
  },
  err: (l) => {
    process.stderr.write(`${l}\n`);
  },
});

process.exitCode = code;
