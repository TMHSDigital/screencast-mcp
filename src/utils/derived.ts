/**
 * What was made from a recording (#574): each successful tool call that read
 * a file (its `input`, or a session's recording) and wrote one (its
 * `outputPath`, or a report folder) is noted in SCREENCAST_HOME/derived.jsonl,
 * so delete_recording can remove the transcripts, translations, edits and
 * bug reports made from a recording, and what was made from those in turn.
 */
import { appendFileSync, existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { renameWithRetry, withRegistryLock } from "./fileLock.js";
import { homeRoot, isWithin } from "./paths.js";

export interface DerivedEntry {
  source: string;
  output: string;
  tool: string;
  at: string;
}

/** Tools whose `outputDir` is a folder they made for their own files. */
const FOLDER_TOOLS = new Set(["bug_report", "step_guide"]);
/** Tools whose output is not a file made from the input. */
const SKIP_TOOLS = new Set(["delete_recording", "start_recording", "stop_recording", "save_replay"]);

export function derivedLogPath(root: string = homeRoot()): string {
  return join(root, "derived.jsonl");
}

const key = (p: string) => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));

/** Note that `tool` made `outputs` from `source`. Best effort: a failure to
 * write the note never fails the tool call. */
export function noteDerived(tool: string, source: string, outputs: readonly string[], root: string = homeRoot()): void {
  const lines = outputs
    .filter((o) => key(o) !== key(source))
    .map((o) => JSON.stringify({ source: resolve(source), output: resolve(o), tool, at: new Date().toISOString() } satisfies DerivedEntry));
  if (lines.length === 0) return;
  const path = derivedLogPath(root);
  const append = () => appendFileSync(path, `${lines.join("\n")}\n`);
  try {
    // Under the log's lock, so a delete rewriting the log meanwhile in another
    // server instance cannot drop this line with the old file (#627).
    withRegistryLock(path, append, 2_000);
  } catch {
    try {
      append();
    } catch {
      // The note is a convenience for later clean-up.
    }
  }
}

/** The source and outputs of a finished tool call, from its arguments and
 * result, or null when it made nothing from a file. */
export function derivedOf(
  tool: string,
  args: Record<string, unknown>,
  result: Record<string, unknown> | undefined,
  sessionPath: (id: string) => string | undefined,
): { source: string; outputs: string[] } | null {
  if (SKIP_TOOLS.has(tool) || !result) return null;
  const source =
    typeof args.input === "string" ? args.input : typeof args.sessionId === "string" ? sessionPath(args.sessionId) : undefined;
  if (!source) return null;
  const outputs: string[] = [];
  if (typeof result.outputPath === "string") outputs.push(result.outputPath);
  if (FOLDER_TOOLS.has(tool) && typeof result.outputDir === "string") outputs.push(result.outputDir);
  return outputs.length > 0 ? { source, outputs } : null;
}

export function readDerived(root: string = homeRoot()): DerivedEntry[] {
  let text: string;
  try {
    text = readFileSync(derivedLogPath(root), "utf8");
  } catch {
    return [];
  }
  const out: DerivedEntry[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line) as Partial<DerivedEntry>;
      if (typeof e.source === "string" && typeof e.output === "string") out.push(e as DerivedEntry);
    } catch {
      // A torn last line from a crash.
    }
  }
  return out;
}

/**
 * Everything made from `video`, directly or from something made from it,
 * that still exists under SCREENCAST_HOME (files a call wrote elsewhere are
 * the user's). Folders are only the report folders a tool made for itself.
 */
export function derivedFrom(video: string, root: string = homeRoot()): { files: string[]; dirs: string[] } {
  const entries = readDerived(root);
  const seen = new Set([key(video)]);
  const queue = [key(video)];
  const files: string[] = [];
  const dirs: string[] = [];
  while (queue.length > 0) {
    const from = queue.shift()!;
    for (const e of entries) {
      if (key(e.source) !== from || seen.has(key(e.output))) continue;
      seen.add(key(e.output));
      queue.push(key(e.output));
      if (!existsSync(e.output) || !isWithin(e.output, root)) continue;
      const st = statSync(e.output);
      if (st.isFile()) files.push(e.output);
      else if (st.isDirectory() && FOLDER_TOOLS.has(e.tool)) dirs.push(e.output);
    }
  }
  return { files, dirs };
}

/** Drop the notes about `paths` (as source or output) once they are deleted. */
export function forgetDerived(paths: readonly string[], root: string = homeRoot()): void {
  const gone = new Set(paths.map(key));
  const path = derivedLogPath(root);
  const rewrite = () => {
    // Read and replace under the lock that appends take, so a line another
    // server instance adds meanwhile is not lost with the old file (#627).
    const entries = readDerived(root);
    const kept = entries.filter((e) => !gone.has(key(e.source)) && !gone.has(key(e.output)));
    if (kept.length === entries.length) return;
    const tmp = `${path}.${process.pid}.tmp`;
    try {
      writeFileSync(tmp, kept.map((e) => JSON.stringify(e)).join("\n") + (kept.length > 0 ? "\n" : ""));
      renameWithRetry(tmp, path);
    } catch {
      rmSync(tmp, { force: true });
    }
  };
  try {
    withRegistryLock(path, rewrite, 2_000);
  } catch {
    // Lock busy: the lines stay, and the next delete tries again.
  }
}
