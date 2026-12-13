/**
 * Absolute paths for the programs the server starts.
 *
 * On Windows, a program named without a folder is looked up in the current
 * directory before PATH, and the server's current directory is whatever the
 * client started it in (often an open project). So nothing is spawned by a
 * bare name: Windows' own programs come from %SystemRoot%, and anything else
 * is found by walking PATH's absolute entries here.
 */
import { accessSync, constants, lstatSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

export type SystemProgram = "powershell" | "tasklist" | "taskkill" | "explorer" | "rundll32" | "where";

/** The Windows folder (%SystemRoot%), one reading for every caller (#588). */
export function systemRoot(): string {
  const root = process.env.SystemRoot?.trim() || process.env.windir?.trim() || "C:\\Windows";
  return isAbsolute(root) ? root : "C:\\Windows";
}

/** A Windows program by its full path under %SystemRoot%; the bare name elsewhere. */
export function systemProgram(name: SystemProgram): string {
  if (process.platform !== "win32") return name;
  const root = systemRoot();
  if (name === "powershell") return join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  if (name === "explorer") return join(root, "explorer.exe");
  return join(root, "System32", `${name}.exe`);
}

function isProgram(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    if (process.platform !== "win32") accessSync(path, constants.X_OK);
    return true;
  } catch (err) {
    return isAppAlias(path, err);
  }
}

/** An App Execution Alias (winget, python from the Store): a reparse point in
 * WindowsApps that stat cannot open (EACCES) but Windows runs (#573). */
function isAppAlias(path: string, err: unknown): boolean {
  if (process.platform !== "win32" || !/\.exe$/i.test(path)) return false;
  const code = (err as NodeJS.ErrnoException | null)?.code;
  if (code !== "EACCES" && code !== "EPERM" && code !== "UNKNOWN") return false;
  try {
    const l = lstatSync(path);
    return l.isSymbolicLink() || l.isFile();
  } catch {
    return false;
  }
}

/** The extensions a bare name is tried with: what Windows itself runs without
 * a shell (.com, .exe), plus `extra` (for example .cmd for a shell). */
function extensions(name: string, extra: readonly string[]): string[] {
  if (process.platform !== "win32") return [""];
  const lower = name.toLowerCase();
  const all = [".com", ".exe", ...extra];
  return all.some((e) => lower.endsWith(e)) ? [""] : all;
}

/**
 * The first `name` in PATH's absolute entries, or null. Empty and relative
 * entries (".", "bin") are skipped, so the current directory is only searched
 * when PATH names it by its full path.
 */
export function findOnPath(name: string, extra: readonly string[] = []): string | null {
  const path = process.env.PATH ?? "";
  for (const raw of path.split(delimiter)) {
    const dir = raw.trim().replace(/^"(.*)"$/, "$1");
    if (!dir || !isAbsolute(dir)) continue;
    for (const ext of extensions(name, extra)) {
      const candidate = join(dir, name + ext);
      if (isProgram(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * A program setting such as FFMPEG_PATH: a value with a folder in it is used
 * as given, a bare name is found on PATH. Null when a bare name is not found.
 */
export function resolveProgram(value: string): string | null {
  if (isAbsolute(value) || /[\\/]/.test(value)) return value;
  return findOnPath(value);
}
