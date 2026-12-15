import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { link, mkdir, mkdtemp, rename, rm, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

function canonicalPath(path: string): string {
  // Let the filesystem follow directory links before interpreting "..".
  if (existsSync(path)) return realpathSync.native(path);

  const parent = dirname(path);
  if (parent === path) throw new Error("cannot resolve output directory");
  return join(canonicalPath(parent), basename(path));
}

function checkDestination(path: string): void {
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (existing && !existing.isFile()) throw new Error("expected a regular file destination");
}

export function validateOutputs(out: string, inputs: (string | undefined)[], markdown?: string) {
  checkDestination(out);
  if (markdown !== undefined) checkDestination(markdown);

  const sources = inputs.filter((path): path is string => path !== undefined).map(canonicalPath);
  const report = canonicalPath(out);
  const page = markdown === undefined ? undefined : canonicalPath(markdown);
  const destinations = page === undefined ? [report] : [report, page];

  if (page !== undefined) {
    for (const path of [...sources, report]) {
      const suffix = path.slice(page.length);
      if (path.startsWith(page) && /^\.(dataset|scatter)-\d+\.svg$/i.test(suffix))
        throw new Error("output must differ from generated chart paths");
    }
  }

  // Distinct filenames can refer to the same underlying file.
  const reserved = [...sources];
  for (const path of destinations) {
    if (reserved.some(input => sameFile(input, path))) throw new Error("output must differ from inputs");
    reserved.push(path);
  }
}

function sameFile(left: string, right: string): boolean {
  if (left === right) return true;

  const a = statSync(left, { bigint: true, throwIfNoEntry: false });
  const b = statSync(right, { bigint: true, throwIfNoEntry: false });
  return a !== undefined && b !== undefined && a.dev === b.dev && a.ino === b.ino;
}

export async function publish(files: ReadonlyMap<string, Iterable<string>>): Promise<void> {
  // Stage beside each destination. Do not replace an earlier report on render or write failure.
  const staged = new Map<string, string>();
  const replaced = new Map<string, string | undefined>();
  try {
    for (const [path, chunks] of files) {
      checkDestination(path);
      const parent = dirname(path);
      await mkdir(parent, { recursive: true });
      const folder = await mkdtemp(join(realpathSync.native(parent), ".urim-"));
      staged.set(path, folder);
      await writeFile(join(folder, "output"), chunks, "utf8");
    }

    for (const [path, folder] of staged) {
      // A hard link keeps the original bytes without copying a large export.
      // The last file has no subsequent replacement to roll back.
      const save = replaced.size + 1 < staged.size && existsSync(path);
      const original = save ? join(folder, "original") : undefined;
      if (original) await link(path, original);

      await rename(join(folder, "output"), path);
      replaced.set(path, original);
    }
  } catch (error) {
    const failures: string[] = [];
    for (const [path, original] of Array.from(replaced).reverse()) {
      try {
        if (original) await rename(original, path);
        else await unlink(path);
      } catch {
        // Keep the backup available if the filesystem also refuses the restore.
        if (original) staged.delete(path);
        failures.push(original ? `${path} (original at ${original})` : path);
      }
    }
    if (failures.length) {
      throw new Error(`could not restore ${failures.join(", ")}`, { cause: error });
    }
    throw error;
  } finally {
    for (const folder of staged.values()) await rm(folder, { recursive: true, force: true });
  }
}
