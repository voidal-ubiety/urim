import { generateProviders, parseRegistry } from "./providers.ts";

export type CliIo = {
  readText(path: string): Promise<string>;
  writeText(path: string, text: string): Promise<void>;
  out(line: string): void;
  err(line: string): void;
};

const USAGE = ["usage:", "  urim providers --registry <registry.json> --out <file.ts>"];
const HELP = new Set(["--help", "-h", "help"]);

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
  if ((command !== undefined && HELP.has(command)) || rest.some((arg) => arg === "--help" || arg === "-h")) {
    USAGE.forEach(io.out);
    return 0;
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
    const registry = parseRegistry(JSON.parse(await io.readText(registryPath)));
    const source = generateProviders(registry, {
      source: registryPath,
      ...(importFrom === undefined ? {} : { importFrom }),
    });

    await io.writeText(outputPath, source);
    io.out(`wrote ${outputPath}${registry.example ? " (EXAMPLE DATA)" : ""}`);
    return 0;
  } catch (error) {
    io.err(`urim providers: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
};
