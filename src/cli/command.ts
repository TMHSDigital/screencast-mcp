/**
 * How record quotes, shows and masks the command it runs (#599): cmd.exe and
 * MSVC quoting, the readable form for evidence.json, and secret masking of
 * text and sidecars. Moved out of cli.ts, which re-exports all of it.
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { DEFAULT_SECRET_PATTERN, maskSecrets } from "../utils/secrets.js";
import { errorMessage } from "../utils/errors.js";

// cmd.exe metacharacters, escaped with ^ (the set cross-spawn uses).
const CMD_META = /([()\][%!^"`<>&|;, *?])/g;
// Windows batch shims re-parse their arguments (%*), so they need a second
// round of ^ escaping; .exe targets must not get one.
const BATCH_SHIM = /(\.(cmd|bat)$)|^(npm|npx|pnpm|yarn|corepack)$/i;

/** One argument quoted for the MSVC runtime (CommandLineToArgvW rules):
 * backslashes before a quote and at the end are doubled, quotes escaped. */
function msvcQuote(arg: string): string {
  const escaped = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1");
  return `"${escaped}"`;
}

const NEEDS_QUOTES = /[\s"&|<>^()!;'`$*?%,[\]]/;

/** The command after `--` as one shell line for `spawn(..., { shell: true })`.
 * A single argument is used as written (so `-- "npm test && npm run e2e"` and
 * --command-env lines work). Several are joined, quoting each that needs it:
 * on Windows for cmd.exe (MSVC quoting, then ^ on every cmd metacharacter so
 * cmd's own quote state never matters, twice for npm/npx/.cmd shims, #257),
 * elsewhere for sh with single quotes. */
export function commandLine(command: readonly string[], platform: NodeJS.Platform = process.platform): string {
  if (command.length === 1) return command[0] ?? "";
  if (platform !== "win32") {
    return command.map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(" ");
  }
  const batch = BATCH_SHIM.test(command[0] ?? "");
  return command
    .map((a, i) => {
      if (i === 0) {
        // cmd.exe /s strips only the outer quotes node adds, so a quoted
        // program path keeps its spaces; ^-escaping the quote instead would
        // stop it opening a quoted run and cmd would split at the first space.
        return a !== "" && NEEDS_QUOTES.test(a) ? msvcQuote(a) : a;
      }
      if (!NEEDS_QUOTES.test(a) && a !== "") return a;
      let q = msvcQuote(a).replace(CMD_META, "^$1");
      if (batch) q = q.replace(CMD_META, "^$1");
      return q;
    })
    .join(" ");
}

/** One pattern for a scan or mask that takes a single regex: the default
 * secrets plus the caller's own, never the caller's alone. */
export function secretQuery(pattern?: string): string {
  return pattern ? `(?:${DEFAULT_SECRET_PATTERN})|(?:${pattern})` : DEFAULT_SECRET_PATTERN;
}

/** Text with secrets masked: the default pattern, and a --secret-pattern too
 * when one is given. */
export function maskText(text: string, pattern?: string): string {
  const once = maskSecrets([text], DEFAULT_SECRET_PATTERN)[0] ?? text;
  return pattern ? (maskSecrets([once], pattern)[0] ?? once) : once;
}

/** Mask every string in a JSON Lines sidecar in place; a line that is not
 * JSON is masked as text. Missing files are skipped. */
export function maskSidecar(path: string, pattern: string | undefined, warn: (msg: string) => void): void {
  if (!existsSync(path)) return;
  const maskValue = (v: unknown): unknown =>
    typeof v === "string" ? maskText(v, pattern) : Array.isArray(v) ? v.map(maskValue) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, maskValue(x)])) : v;
  try {
    const lines = readFileSync(path, "utf8").split(/\r?\n/);
    const out = lines.map((line) => {
      if (!line.trim()) return line;
      try {
        return JSON.stringify(maskValue(JSON.parse(line)));
      } catch {
        return maskText(line, pattern);
      }
    });
    writeFileSync(path, out.join("\n"));
  } catch (err) {
    rmSync(path, { force: true });
    warn(`could not mask ${path}, so it was removed: ${errorMessage(err)}`);
  }
}

/** The command as a person would type it, for evidence.json and logs. */
export function displayCommand(command: readonly string[]): string {
  if (command.length === 1) return command[0] ?? "";
  return command.map((a) => (NEEDS_QUOTES.test(a) || a === "" ? `"${a.replace(/"/g, '\\"')}"` : a)).join(" ");
}
