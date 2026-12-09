// Shared test helpers (not a test file: vitest only collects *.test.ts).
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** Narrow away `undefined` (an index read under noUncheckedIndexedAccess, a
 * find(), a regex group), failing the test with a clear message instead. */
export function defined<T>(value: T | undefined, what = "value"): T {
  if (value === undefined) throw new Error(`Expected ${what} to be defined.`);
  return value;
}

/** The argument after `flag` in an ffmpeg-style argument list. */
export function argAfter(args: readonly string[], flag: string): string {
  const i = args.indexOf(flag);
  if (i === -1) throw new Error(`Expected ${flag} in the arguments.`);
  return defined(args[i + 1], `a value after ${flag}`);
}

const SRC_DIR = fileURLToPath(new URL("..", import.meta.url));

/** Source files (tests aside) changed after `bundle` was built, newest first. */
function newerSources(bundle: string): string[] {
  const built = statSync(bundle).mtimeMs;
  const newer: Array<{ path: string; at: number }> = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "__tests__") continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (statSync(path).mtimeMs > built) newer.push({ path, at: statSync(path).mtimeMs });
    }
  };
  walk(SRC_DIR);
  return newer.sort((a, b) => b.at - a.at).map((n) => n.path);
}

/**
 * Why a suite that spawns a file from dist/ cannot trust it, or null when it
 * can (#503). A missing bundle is a problem only where a build is expected
 * (CI, or REQUIRE_FFMPEG=1): a plain `npm test` on a fresh clone still skips.
 * A bundle older than the source is always one, since the suite would pass
 * against code that is no longer there.
 */
export function bundleProblem(bundle: string): string | null {
  if (!existsSync(bundle)) {
    return process.env.CI || process.env.REQUIRE_FFMPEG ? `${bundle} is missing: run \`npm run build\` before the tests.` : null;
  }
  const newer = newerSources(bundle);
  return newer.length ? `${bundle} is older than ${newer.length} source file(s), such as ${newer[0]}: run \`npm run build\`.` : null;
}
