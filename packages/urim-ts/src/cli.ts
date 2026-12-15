import { readFileSync } from "node:fs";
import { validateOutputs } from "./cli-files.ts";
import { compareProviders, evalUsage, inspectEvaluation, inspectUsage } from "./eval-cli.ts";
import { generateProviders, parseRegistry } from "./providers.ts";

export type CliIo = {
  readText(path: string): Promise<string>;
  readLines?(path: string): AsyncIterable<string>;
  publish(files: ReadonlyMap<string, Iterable<string>>): Promise<void>;
  out(line: string): void;
  err(line: string): void;
};

const USAGE = [
  "usage:",
  "  urim providers --registry <registry.json> --out <file.ts>",
  evalUsage,
  inspectUsage,
  "  urim help <command>     Show options and examples (e.g. urim help eval compare).",
  "  urim man                Read the complete offline manual.",
];

function showHelp(topic: string, io: CliIo): number {
  if (!topic) {
    USAGE.forEach(io.out);
    return 0;
  }

  const manual = readFileSync(new URL(import.meta.resolve("#cli-manual")), "utf8").trimEnd();
  if (topic === "man") {
    io.out(manual);
    return 0;
  }

  const section = manual.split("\n## ").slice(1).find(part => part.startsWith(`urim ${topic}\n`));
  if (section) {
    io.out(section.trimEnd());
    return 0;
  }

  io.err(`Unknown help topic: ${topic}. Run urim --help to list commands.`);
  return 1;
}

const parseFlags = (argv: readonly string[]): Map<string, string | undefined> => {
  const flags = new Map<string, string | undefined>();
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]!;
    if (!flag.startsWith("--")) continue;

    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      flags.set(flag, undefined);
    } else {
      flags.set(flag, next);
      i++;
    }
  }

  return flags;
};

export const main = async (argv: readonly string[], io: CliIo): Promise<number> => {
  const [command, ...rest] = argv;
  if (command === "help" || command === "--help" || command === "-h") {
    return showHelp(rest.join(" "), io);
  }
  if (command === "man" && rest.length === 0) return showHelp("man", io);
  if (rest.includes("--help") || rest.includes("-h")) {
    const topic = command === "eval" && rest[0] && !rest[0].startsWith("-") ? `eval ${rest[0]}` : command!;
    return showHelp(topic, io);
  }

  if (command === "eval" && (rest[0] === "compare" || rest[0] === "inspect")) {
    try { return await (rest[0] === "compare" ? compareProviders : inspectEvaluation)(rest.slice(1), io); }
    catch (error) {
      io.err(`urim eval ${rest[0]}: ${error instanceof Error ? error.message : "comparison failed"}`);
      return 1;
    }
  }

  const flags = parseFlags(rest);
  const registryPath = flags.get("--registry");
  const outputPath = flags.get("--out");
  const importFrom = flags.get("--import");

  if (command !== "providers" || registryPath === undefined || outputPath === undefined) {
    USAGE.forEach(io.err);
    return 1;
  }

  try {
    validateOutputs(outputPath, [registryPath]);
    const registry = parseRegistry(JSON.parse(await io.readText(registryPath)));
    const source = generateProviders(registry, {
      source: registryPath,
      ...(importFrom === undefined ? {} : { importFrom }),
    });

    await io.publish(new Map([[outputPath, [source]]]));
    io.out(`wrote ${outputPath}${registry.example ? " (EXAMPLE DATA)" : ""}`);
    return 0;
  } catch (error) {
    io.err(`urim providers: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
};
