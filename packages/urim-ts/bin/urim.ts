#!/usr/bin/env node
// Bind the CLI to the real filesystem. Only explicit live comparisons use the network.
import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { publish } from "../src/cli-files.ts";
import { main } from "../src/cli.ts";

const code = await main(process.argv.slice(2), {
  async readText(path) {
    const bytes = await readFile(path);
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  },
  readLines: (path) =>
    createInterface({
      input: createReadStream(path, "utf8"),
      crlfDelay: Infinity,
    }),
  publish,
  out: (l) => {
    process.stdout.write(`${l}\n`);
  },
  err: (l) => {
    process.stderr.write(`${l}\n`);
  },
});

process.exitCode = code;
