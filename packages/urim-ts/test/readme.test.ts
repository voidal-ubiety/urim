import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
const rootReadme = readFileSync(new URL("../../../README.md", import.meta.url), "utf8");
const example = "packages/conformance/first-user.mts";

test("both READMEs link to the runnable offline example and show its output", () => {
  for (const doc of [rootReadme, readme]) {
    assert.ok(doc.includes(`${example})`));
    assert.ok(doc.includes("`billing 1; auth 401 1`"));
  }

  const source = readFileSync(new URL(`../../../${example}`, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    fileName: "first-user.mts",
    compilerOptions: { module: ts.ModuleKind.NodeNext, target: ts.ScriptTarget.ES2022 },
  });
  const file = fileURLToPath(new URL("../.readme-quickstart.tmp.mjs", import.meta.url));
  writeFileSync(file, outputText);
  try {
    const out = execFileSync(process.execPath, ["--conditions=urim-dev-source", file], {
      encoding: "utf8",
      env: {},
    });
    assert.equal(out.trim(), "billing 1; auth 401 1");
  } finally {
    rmSync(file, { force: true });
  }
});

test("the guides distinguish published installs from the source build", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  for (const doc of [rootReadme, readme]) {
    assert.equal(doc.match(/npm install @voidal-ubiety\/urim@([\w.-]+)/)?.[1], "0.1.0-alpha.1");
    assert.ok(doc.includes(pkg.version));
    assert.match(doc, /source[\s\S]{0,120}eval compare/i);
  }
  assert.doesNotMatch(readme, /slice \d|Port of urim|throw result\.error/);
});

test("the standalone compile command loads the Node declarations", () => {
  assert.match(readme, /npx tsc .*--types node .*first-user\.mts/);
});
