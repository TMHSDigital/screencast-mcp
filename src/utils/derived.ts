/**
 * What was made from a recording (#574): each successful tool call that read
 * a file (its `input`, or a session's recording) and wrote one (its
 * `outputPath`, or a report folder) is noted in SCREENCAST_HOME/derived.jsonl,
 * so delete_recording can remove the transcripts, translations, edits and
 * bug reports made from a recording, and what was made from those in turn.
 */
import { appendFileSync, existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { renameWithRetry, withRegistryLock } from "./fileLock.js";
import { homeRoot, isWithin } from "./paths.js";

export interface DerivedEntry {
  source: string;
  output: string;
  tool: string;
  at: string;
}

/** Tools whose `outputDir` holds their files, and the names of those files
 * (REPORT_FILES in bugReport.ts, GUIDE_FILES in stepGuide.ts). The folder may
 * be one the caller named and shares with other files, so only these go. */
export const FOLDER_FILES: Record<string, { files: RegExp; images?: { dir: string; files: RegExp } }> = {
  bug_report: { files: /^(report\.(md|json)|clip\.mp4|contact-sheet\.png|repro\.(gif|webp))$/ },
  step_guide: { files: /^guide\.(md|html)$/, images: { dir: "images", files: /^step-\d+\.png$/ } },
};
const FOLDER_TOOLS = new Set(Object.keys(FOLDER_FILES));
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

/** A file changed after its note was written is no longer the one the call
 * made: a later call, a recording or the user put a new file at that path. */
function rewrittenSince(path: string, at: string): boolean {
  const noted = Date.parse(at);
  try {
    return Number.isFinite(noted) && statSync(path).mtimeMs > noted + 1_000;
  } catch {
    return true;
  }
}

/** The files a folder tool wrote in `dir`, by name. */
function folderFiles(tool: string, dir: string): string[] {
  const spec = FOLDER_FILES[tool];
  if (!spec) return [];
  const list = (d: string, re: RegExp) => {
    try {
      return readdirSync(d)
        .filter((n) => re.test(n))
        .map((n) => join(d, n))
        .filter((p) => statSync(p).isFile());
    } catch {
      return [];
    }
  };
  return [...list(dir, spec.files), ...(spec.images ? list(join(dir, spec.images.dir), spec.images.files) : [])];
}

/**
 * Everything made from `video`, directly or from something made from it,
 * that still exists under SCREENCAST_HOME (files a call wrote elsewhere are
 * the user's). Only the newest note for an output counts: a name a later
 * call reused belongs to that call's source. A report folder contributes the
 * files its tool wrote there, never the folder's other contents; `dirs` are
 * those folders, to be removed only once they are empty.
 */
export function derivedFrom(video: string, root: string = homeRoot()): { files: string[]; dirs: string[] } {
  const latest = new Map<string, DerivedEntry>();
  for (const e of readDerived(root)) latest.set(key(e.output), e);
  const entries = [...latest.values()];
  const seen = new Set([key(video)]);
  const queue = [key(video)];
  const files: string[] = [];
  const dirs: string[] = [];
  const home = key(root);
  while (queue.length > 0) {
    const from = queue.shift()!;
    for (const e of entries) {
      if (key(e.source) !== from || seen.has(key(e.output))) continue;
      seen.add(key(e.output));
      queue.push(key(e.output));
      if (!existsSync(e.output) || !isWithin(e.output, root)) continue;
      const st = statSync(e.output);
      if (st.isFile()) {
        if (!rewrittenSince(e.output, e.at)) files.push(e.output);
      } else if (st.isDirectory() && FOLDER_TOOLS.has(e.tool)) {
        files.push(...folderFiles(e.tool, e.output).filter((f) => !rewrittenSince(f, e.at)));
        // SCREENCAST_HOME and its own folders (edits, recordings) stay.
        if (key(e.output) !== home && key(dirname(e.output)) !== home) dirs.push(e.output);
      }
    }
  }
  return { files: [...new Set(files)], dirs };
}

/** What was made from `video`, and from what was made from it, newest
 * first (#565): each output with the tool, when, what it was made from, and
 * its re-renderable .edit.json when it has one. Outputs that are gone or
 * were rewritten since are left out. Read-only. */
export function madeFrom(
  video: string,
  root: string = homeRoot(),
): Array<{ path: string; tool: string; at: string; from: string; editSpec?: string }> {
  const latest = new Map<string, DerivedEntry>();
  for (const e of readDerived(root)) latest.set(key(e.output), e);
  const entries = [...latest.values()];
  const seen = new Set([key(video)]);
  const queue = [key(video)];
  const out: Array<{ path: string; tool: string; at: string; from: string; editSpec?: string }> = [];
  while (queue.length > 0) {
    const from = queue.shift()!;
    for (const e of entries) {
      if (key(e.source) !== from || seen.has(key(e.output))) continue;
      seen.add(key(e.output));
      queue.push(key(e.output));
      if (!existsSync(e.output) || rewrittenSince(e.output, e.at)) continue;
      const spec = `${e.output}.edit.json`;
      out.push({ path: e.output, tool: e.tool, at: e.at, from: e.source, ...(existsSync(spec) ? { editSpec: spec } : {}) });
    }
  }
  return out.sort((a, b) => b.at.localeCompare(a.at));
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
